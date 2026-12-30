import * as C from '@agent-delegate/contracts';
import type { DriverRegistry } from '../adapters/drivers/core/driver-registry.js';
import { GuardianAutoReviewer } from '../adapters/drivers/core/guardian-auto-reviewer.js';
import type { PermissionBroker } from '../adapters/drivers/core/permission-broker.js';
import type { CodexQuotaClient } from '../adapters/host-probe/codex-quota-client.js';
import { MultiEngineQuotaAdapter } from '../adapters/host-probe/multi-engine-quota-adapter.js';
import type { DoctorService } from '../application/doctor/index.js';
import { buildChannelSessionIds, type DagOrchestrator } from '../application/plans/index.js';
import type { DriverRunService } from '../application/runs/index.js';
import { isRateLimitMessage } from '../domain/runs/session-and-failure-policy.js';
import type { ConfigureM5ServerContext } from './runtime-types.js';

export function wireQuotaAndGuardian(p: {
  ctx: ConfigureM5ServerContext;
  permissionBroker: PermissionBroker;
  registry: DriverRegistry;
  quotaClient: CodexQuotaClient;
  driverEnv: NodeJS.ProcessEnv;
  getDoctorService: () => DoctorService | null;
  getRunService: () => DriverRunService | null;
}) {
  const { ctx } = p;
  const home = ctx.userHomeDir ? { userHomeDir: ctx.userHomeDir } : {};
  const quotaGovernor = new MultiEngineQuotaAdapter({
    codexQuotaClient: p.quotaClient,
    env: p.driverEnv,
    ...home,
  });
  const runAdapters = new Map<string, C.AdapterId>();
  const unsubscribe = ctx.eventBus.addListener((env) => {
    const d = env.payload as Record<string, unknown> | null;
    if (!ctx.store.isOpen || typeof d !== 'object' || !d || Array.isArray(d)) return;
    if (env.event_type === 'run.starting' || env.event_type === 'run.running') {
      const a = C.AdapterIdSchema.safeParse(d['adapterId']);
      if (!a.success || typeof d['runId'] !== 'string') return;
      if (runAdapters.size > 512) runAdapters.clear();
      runAdapters.set(d['runId'], a.data);
    } else if (env.event_type === 'agent.usage_updated') {
      const rid = typeof d['runId'] === 'string' ? d['runId'] : env.run_id;
      const aid = rid
        ? (runAdapters.get(rid) ?? p.getRunService()?.get(rid)?.adapterId)
        : undefined;
      const [inputTokens, outputTokens] = [
        Number(d['inputTokens']) || 0,
        Number(d['outputTokens']) || 0,
      ];
      if (aid) quotaGovernor.recordTurnUsage({ adapterId: aid, inputTokens, outputTokens });
    } else if (env.event_type === 'run.failed') {
      const a = C.AdapterIdSchema.safeParse(d['adapterId']);
      const err = typeof d['error'] === 'string' ? d['error'] : null;
      const rl = { adapterId: a.data as C.AdapterId, usedPercent5h: 82, blocked: false };
      if (a.success && (d['failureReason'] === 'rate_limited' || isRateLimitMessage(err)))
        quotaGovernor.recordRateLimitSignal(rl);
    }
  });
  const guardianReviewer = new GuardianAutoReviewer({
    timeoutMs: 3000,
    invoker: async (req) => {
      const runs = p.getRunService();
      const doc = p.getDoctorService()?.getCachedReport();
      const hit = doc?.adapters.find(
        (a) => C.getEngineAvailability(a).usable && p.registry.get(a.adapterId),
      );
      const adapterId = hit?.adapterId ?? C.ADAPTER_IDS.find((id) => p.registry.get(id)) ?? null;
      if (!runs || !adapterId) throw new Error('No driver available for GuardianAutoReviewer.');
      const opts = {
        adapterId,
        prompt: req.prompt,
        disableAllTools: true,
        readOnly: true,
        workspaceBound: false,
        timeoutMs: Math.min(3000, req.timeoutMs),
      };
      const created = await runs.create(opts, { suppressBusEvents: true });
      const onAbort = () => void runs.abort(created.runId).catch(() => {});
      if (req.signal.aborted) onAbort();
      else req.signal.addEventListener('abort', onAbort, { once: true });
      try {
        return { rawText: (await runs.waitForRun(created.runId)).text, adapterId, model: null };
      } finally {
        req.signal.removeEventListener('abort', onAbort);
      }
    },
  });
  p.permissionBroker.setGuardianReviewer(guardianReviewer);
  const dispose = () => (unsubscribe(), p.permissionBroker.setGuardianReviewer(undefined));
  return { quotaGovernor, guardianReviewer, dispose };
}

type DisposeOpts = Partial<
  Record<'workspaceId' | 'channelId' | 'planId' | 'targetPath', string | null>
>;

export function createIdleWorktreeSessionDisposer(p: {
  ctx: ConfigureM5ServerContext;
  runs: DriverRunService;
  getOrchestrator: () => DagOrchestrator | null;
}) {
  return async (o: DisposeOpts) => {
    const orch = p.getOrchestrator();
    if (o.targetPath) await p.runs.disposeSessionsUnderPath(o.targetPath);
    const { channels, roomAgentSessions, subtasks } = p.ctx.store.repos;
    const ch = o.channelId ? channels.findById(o.channelId) : null;
    for (const c of ch ? [ch] : o.workspaceId ? channels.listByWorkspace(o.workspaceId) : []) {
      const act = p.runs.getActiveRunsForChannel(c.id, { includeSubtasks: true }).length > 0;
      if (c.type !== 'planner' || act || orch?.isChannelBusy(c.id)) continue;
      const rows = roomAgentSessions.listByChannel(c.id).map((s) => s.rosterAgentId);
      const ids = new Set([c.plannerAgentId, c.defaultRoleId, ...rows].filter(Boolean) as string[]);
      for (const id of ids)
        for (const sid of buildChannelSessionIds(c.id, id)) await p.runs.disposeSession(sid);
    }
    if (o.planId && orch)
      for (const st of subtasks.listByPlan(o.planId)) await orch.disposeSubtaskSession(st);
  };
}
