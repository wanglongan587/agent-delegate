import crypto from 'node:crypto';
import type { AdapterId, HighRiskDiffFuseReport } from '@agent-delegate/contracts';
import type { PermissionRequestsRepositoryPort } from '../../ports/repositories.js';
import type { EventBusFullPort } from '../../ports/runtime.js';

export function emitHighRiskFuseInterrupt(input: {
  readonly report: HighRiskDiffFuseReport;
  readonly stage: 'pre_verify' | 'pre_merge' | 'pre_pr';
  readonly planId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly subtaskId?: string | null;
  readonly runId: string;
  readonly sessionId: string;
  readonly processRunId?: string | null;
  readonly agentId?: string | null;
  readonly adapterId: AdapterId;
  readonly command?: string | null;
  readonly now: string;
  readonly permissionRequestsRepo?: PermissionRequestsRepositoryPort;
  readonly eventBus: EventBusFullPort;
}): string | null {
  const {
    report,
    stage,
    workspaceId,
    channelId,
    runId,
    sessionId,
    now,
    command,
    permissionRequestsRepo: repo,
    eventBus,
  } = input;
  const targetPaths = [...new Set(report.hits.map((h) => h.filePath))];
  const description = `[${report.fingerprint}] High-risk diff fuse (${stage}): ${report.hits.map((h) => `${h.category}:${h.filePath}`).join(', ')}`;
  let permId: string | null = null;
  let inserted = false;
  if (repo) {
    const existing = repo
      .list({ status: 'pending', sessionId })
      .find(
        (r) =>
          r.toolName === 'high_risk_diff_fuse' &&
          r.description.startsWith(`[${report.fingerprint}]`),
      );
    if (existing) {
      permId = existing.id;
    } else {
      permId = crypto.randomUUID();
      inserted = true;
      const base = {
        runId,
        sessionId,
        toolName: 'high_risk_diff_fuse',
        category: 'other' as const,
        description,
      };
      repo.create({
        id: permId,
        ...base,
        processRunId: input.processRunId ?? null,
        workspaceId,
        channelId,
        subtaskId: input.subtaskId ?? null,
        agentId: input.agentId ?? null,
        adapterId: input.adapterId,
        targetPaths,
        command: command ?? null,
        status: 'pending',
        createdAt: now,
      });
      const opt = {
        ...(targetPaths.length ? { targetPaths } : {}),
        ...(command ? { command } : {}),
      };
      eventBus.publishCanonicalAgentEvent(
        { type: 'permission_requested', ...base, timestamp: now, requestId: permId, ...opt },
        { workspace_id: workspaceId, channel_id: channelId },
      );
    }
  }
  if (inserted || !repo) {
    eventBus.publish({
      event_type: 'plan.high_risk_fuse_triggered',
      workspace_id: workspaceId,
      channel_id: channelId,
      run_id: runId,
      created_at: now,
      payload: {
        planId: input.planId,
        workspaceId,
        subtaskId: input.subtaskId ?? null,
        stage,
        permissionRequestId: permId,
        report,
      },
    });
  }
  return permId;
}
