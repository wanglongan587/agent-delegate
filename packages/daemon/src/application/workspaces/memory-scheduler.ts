import type { AutomaticMemoryResponse } from '@agent-delegate/contracts';
import {
  extractionPrompt,
  nextMemoryRun,
  parseProposals,
  selectMemoryMaterial,
} from '../../domain/workspaces/automatic-memory-policy.js';
import type {
  MemoryBatch,
  MemoryExtractor,
  MemoryInput,
  MemoryProposal,
  MemoryRepository,
  MemorySource,
  MemoryState,
} from '../../ports/automatic-memory.js';
import type { WorkspacesRepositoryPort } from '../../ports/repositories-core.js';
import { DaemonServiceError } from '../../ports/service-errors.js';

export interface MemorySchedulerDeps {
  repo: MemoryRepository;
  workspaces: Pick<WorkspacesRepositoryPort, 'list' | 'findById'>;
  now: () => Date;
  sync: (ws: string) => void;
  apply: (ws: string, proposal: MemoryProposal, input: MemoryInput) => string | undefined;
  sources: (ws: string) => MemorySource[];
  extract: MemoryExtractor;
  busy: () => boolean;
  notify?: (ws: string, id: string) => void;
}

export const sourceBinding = (s: MemorySource) =>
  JSON.stringify([s.roleId, s.adapterId, s.model, s.connectionId, s.billing, s.authorized]);
type LastRun = NonNullable<AutomaticMemoryResponse['lastRun']>;
type Work = {
  batch: MemoryBatch;
  source: MemorySource;
  material: ReturnType<typeof selectMemoryMaterial>['material'];
  revision: number;
};
const uncertain = '未收到确定回执。请先核对服务方记录，本批不会自动重发。';

function choose(state: MemoryState, sources: MemorySource[]) {
  const { roleId, billing, allowPaid } = state.settings;
  const allowed = sources.filter(
    (s) => s.available && (s.adapterId === 'pi' || s.adapterId === 'claude-code'),
  );
  if (roleId === null) return allowed.find((s) => s.authorized && s.billing === 'subscription');
  return allowed.find(
    (s) =>
      s.roleId === roleId &&
      state.binding === sourceBinding(s) &&
      (billing === 'subscription' || (billing === 'metered' && allowPaid)),
  );
}
export class MemoryScheduler {
  private timer?: ReturnType<typeof setInterval>;
  private active = new Map<string, { task: Promise<void>; signal: AbortController }>();
  private closed = false;
  private repo: MemoryRepository;
  constructor(private deps: MemorySchedulerDeps) {
    this.repo = deps.repo;
  }
  start() {
    if (this.timer || this.closed) return;
    const tick = () => {
      void this.tick().catch(() => {
        /* Durable work remains pending for the next tick. */
      });
    };
    this.timer = setInterval(tick, 60_000);
    this.timer.unref();
    tick();
  }
  async tick() {
    for (const { id } of this.deps.workspaces.list()) {
      if (this.closed) return;
      await this.run(id, false);
    }
  }
  async dispose() {
    this.closed = true;
    clearInterval(this.timer);
    const active = [...this.active.values()];
    for (const entry of active) entry.signal.abort();
    await Promise.allSettled(active.map((e) => e.task));
  }
  run(ws: string, manual: boolean) {
    const current = this.active.get(ws);
    if (current) return current.task;
    if (this.closed) return Promise.resolve();
    const signal = new AbortController();
    const task = this.process(ws, manual, signal.signal).finally(() => this.active.delete(ws));
    this.active.set(ws, { task, signal });
    return task;
  }
  private record(
    ws: string,
    state: MemoryState,
    status: LastRun['status'],
    detail: string,
    batch?: MemoryBatch,
  ) {
    const now = this.deps.now();
    state.lastRun = { status, detail, at: now.toISOString() };
    state.nextRunAt = nextMemoryRun(now, state.settings);
    this.repo.saveState(ws, state);
    if (batch) this.repo.saveBatch(ws, { ...batch, status });
  }
  acknowledge(ws: string, at: string) {
    this.repo.atomic(() => {
      const state = this.repo.state(ws);
      const batch = this.repo.pending(ws);
      if (!state || batch?.status !== 'uncertain' || state.lastRun?.at !== at)
        throw new DaemonServiceError(409, 'MEMORY_CHANGED', '待核对的批次已变化。');
      state.cursor = batch.last;
      this.record(ws, state, 'skipped', '已核对并跳过这一批。', batch);
    });
  }
  private claim(ws: string, manual: boolean): Work | undefined {
    const state = this.repo.state(ws)!;
    const now = this.deps.now();
    const active = this.repo.pending(ws);
    if (active) {
      if (active.status === 'running' && now.getTime() - Date.parse(active.at) > 120000) {
        this.record(ws, state, 'uncertain', uncertain, active);
      }
      return;
    }
    if (
      !manual &&
      (!state.settings.enabled || Date.parse(state.nextRunAt) > now.getTime() || this.deps.busy())
    )
      return;
    const input = this.repo.inputs(ws, state.cursor, 128);
    const selected = selectMemoryMaterial(input);
    const material = selected.material.filter((m) => m.seq <= selected.through);
    if (!material.length) {
      state.cursor = selected.through || state.cursor;
      this.record(ws, state, 'skipped', '没有新增的可整理内容。');
      return;
    }
    const source = choose(state, this.deps.sources(ws));
    if (!source) {
      this.record(
        ws,
        state,
        'skipped',
        '等待已授权的经济订阅恢复。请检查模型来源、计费方式、额度和工具隔离。',
      );
      return;
    }
    const batch: MemoryBatch = {
      first: input[0]!.seq,
      last: selected.through,
      at: now.toISOString(),
      status: 'running',
      result: [],
      binding: sourceBinding(source),
    };
    this.record(
      ws,
      state,
      'running',
      '正在整理 · ' + source.adapterId + ' / ' + source.model,
      batch,
    );
    return { source, batch, material, revision: state.settings.version };
  }

  private merge(ws: string) {
    const conflicts: string[] = [];
    this.repo.atomic(() => {
      const batch = this.repo.pending(ws);
      if (batch?.status !== 'saved') return;
      const state = this.repo.state(ws)!;
      const inputs = this.repo.inputs(ws, batch.first - 1, 128);
      for (const p of batch.result) {
        const input = inputs.find((i) => i.seq === p.seq && i.seq <= batch.last);
        if (!input) continue;
        const id = this.deps.apply(ws, p, input);
        if (id) conflicts.push(id);
      }
      state.cursor = batch.last;
      this.record(ws, state, 'completed', '已整理本批新增内容。', { ...batch, result: [] });
    });
    for (const id of conflicts) this.deps.notify?.(ws, id);
  }

  private async process(ws: string, manual: boolean, signal: AbortSignal) {
    this.deps.sync(ws);
    if (this.repo.pending(ws)?.status === 'saved') {
      this.merge(ws);
      return;
    }
    const work = this.repo.atomic(() => this.claim(ws, manual));
    if (!work) return;
    let reply: string | null;
    try {
      reply = await this.deps.extract(work.source, extractionPrompt(work.material), signal, () => {
        const state = this.repo.state(ws);
        if (signal.aborted || !state || state.settings.version !== work.revision) return false;
        const selected = choose(state, this.deps.sources(ws));
        return !!selected && sourceBinding(selected) === work.batch.binding;
      });
    } catch {
      reply = null;
    }
    if (!this.deps.workspaces.findById(ws)) return;
    this.repo.atomic(() => {
      const batch = this.repo.pending(ws);
      const state = this.repo.state(ws);
      if (batch?.status !== 'running' || batch.at !== work.batch.at || !state) return;
      if (reply === null) {
        this.record(ws, state, 'uncertain', uncertain, batch);
        return;
      }
      const selected = choose(state, this.deps.sources(ws));
      if (
        !selected ||
        state.settings.version !== work.revision ||
        sourceBinding(selected) !== batch.binding
      ) {
        this.record(
          ws,
          state,
          'uncertain',
          '授权或来源已变更，本批结果已丢弃。请核对后跳过。',
          batch,
        );
        return;
      }
      const result = parseProposals(reply, work.material);
      if (!result) {
        this.record(ws, state, 'failed', '整理结果无效，未更新成功位置。', batch);
        return;
      }
      this.repo.saveBatch(ws, { ...batch, status: 'saved', result });
    });
    this.merge(ws);
  }
}
