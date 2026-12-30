import type * as C from '@agent-delegate/contracts';
import type { CodexQuotaClientPort } from '../../ports/host-probe.js';
import type { QuotaGovernorPort } from '../../ports/quota-governor.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import { computeQuotaRescheduleTargetMs } from './concurrency-admission.js';

interface Opts {
  quotaCacheTtlMs: number;
  quotaClient?: Pick<CodexQuotaClientPort, 'fetchQuota'>;
  doctorService?: DoctorService;
  quotaGovernor?: QuotaGovernorPort;
  requestedGovernorMode?: C.QuotaGovernorMode;
  isDisposed: () => boolean;
  isStoreOpen: () => boolean;
  onAsyncReschedule: () => void;
}

export class QuotaGovernorCoordinator {
  private readonly opts: Opts;
  private cachedCodex: { snapshot: C.QuotaSnapshot | null; fetchedAtMs: number } | null = null;
  private inflightCodex: Promise<C.QuotaSnapshot | null> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private targetMs: number | null = null;

  constructor(options: Opts) {
    this.opts = { ...options, quotaCacheTtlMs: Math.max(0, options.quotaCacheTtlMs) };
  }
  invalidateCache = () => ((this.cachedCodex = null), this.opts.quotaGovernor?.invalidateCache());
  clearRescheduleTimer = () => {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = this.targetMs = null;
  };
  collectInFlightPromises = () => (this.inflightCodex ? [this.inflightCodex] : []);

  async getCodexQuotaSnapshot(forceRefresh = false): Promise<C.QuotaSnapshot | null> {
    const docQ = () =>
      this.opts.doctorService?.getCachedReport()?.adapters.find((a) => a.adapterId === 'codex')
        ?.quota ?? null;
    const c = this.cachedCodex;
    if (!forceRefresh && c && Date.now() - c.fetchedAtMs <= this.opts.quotaCacheTtlMs)
      return c.snapshot;
    if (!this.opts.quotaClient)
      return (this.cachedCodex = { snapshot: docQ(), fetchedAtMs: Date.now() }).snapshot;
    if (this.inflightCodex) return this.inflightCodex;
    const p = this.opts.quotaClient
      .fetchQuota()
      .then((s) => s ?? docQ(), docQ)
      .then((snapshot) => ((this.cachedCodex = { snapshot, fetchedAtMs: Date.now() }), snapshot))
      .finally(() => {
        if (this.inflightCodex === p) this.inflightCodex = null;
      });
    return (this.inflightCodex = p);
  }

  async evaluateForScheduling(i: {
    needsCodexQuota: boolean;
    globalMaxParallel: number;
    primaryAdapters: readonly C.AdapterId[];
    enabledAdapters: readonly C.AdapterId[];
  }) {
    const codexQuota = i.needsCodexQuota ? await this.getCodexQuotaSnapshot() : null;
    const gov = this.opts.quotaGovernor;
    if (!gov)
      return { codexQuota, governorDecision: null, engineStatuses: [] as C.EngineQuotaStatus[] };
    const m = this.opts.requestedGovernorMode;
    const governorDecision = await gov.evaluateDecision({
      primaryAdapters: i.primaryAdapters,
      enabledAdapters: i.enabledAdapters,
      requestedMaxParallel: i.globalMaxParallel,
      ...(m ? { requestedMode: m } : {}),
    });
    return { codexQuota, governorDecision, engineStatuses: await gov.getEngineStatuses() };
  }

  armRescheduleTimer(snap: C.QuotaSnapshot | null, sts: readonly C.EngineQuotaStatus[] = []): void {
    if (this.opts.isDisposed() || !this.opts.isStoreOpen()) return;
    const now = Date.now();
    let tgt = snap !== null ? computeQuotaRescheduleTargetMs(snap, now) : null;
    for (const st of sts) {
      const ms = st.blocked && st.resetsAt ? Date.parse(st.resetsAt) : Number.NaN;
      if (Number.isFinite(ms) && ms > now) tgt = tgt === null ? ms : Math.min(tgt, ms);
    }
    if (tgt === null || (this.timer !== null && this.targetMs === tgt)) return;
    this.clearRescheduleTimer();
    this.targetMs = tgt;
    const delay = Math.min(2_147_483_647, Math.max(1, tgt - now));
    this.timer = setTimeout(() => {
      this.timer = this.targetMs = null;
      if (!this.opts.isDisposed() && this.opts.isStoreOpen()) {
        this.invalidateCache();
        this.opts.onAsyncReschedule();
      }
    }, delay);
    this.timer.unref?.();
  }
}
