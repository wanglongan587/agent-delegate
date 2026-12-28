import path from 'node:path';
import { EntityIdSchema, isTerminalDriverRunStatus } from '@agent-delegate/contracts';
import type { LocalFsPort } from '../../ports/local-fs.js';
import type { EventBusPort } from '../../ports/runtime.js';
import { type RunRecord, WORKSPACE_FILES_CHANGED_DEBOUNCE_MS } from './run-types.js';

interface WorkspaceFilesChangedPending {
  timer: NodeJS.Timeout | null;
  readonly paths: Set<string>;
  lastChannelId: string | null;
  lastRunId: string | null;
  lastSourceTool: string | null;
}

export class WorkspaceChangeNotifier {
  private readonly pendingByWorkspace = new Map<string, WorkspaceFilesChangedPending>();

  constructor(
    private readonly eventBus: EventBusPort,
    private readonly getRuns: () => Iterable<RunRecord>,
    private readonly isDisposed: () => boolean,
    private readonly localFs: LocalFsPort,
  ) {}

  scheduleFilesChanged(
    record: RunRecord,
    sourceTool: string | null,
    paths: readonly string[],
  ): void {
    if (
      !record.isWritable ||
      record.suppressBusEvents ||
      record.workspaceId === null ||
      !EntityIdSchema.safeParse(record.workspaceId).success
    ) {
      return;
    }
    const workspaceId = record.workspaceId;
    let pending = this.pendingByWorkspace.get(workspaceId);
    if (pending === undefined) {
      pending = {
        timer: null,
        paths: new Set<string>(),
        lastChannelId: null,
        lastRunId: null,
        lastSourceTool: null,
      };
      this.pendingByWorkspace.set(workspaceId, pending);
    }
    for (const p of paths) {
      pending.paths.add(p);
    }
    const validChannelId =
      record.channelId !== null && EntityIdSchema.safeParse(record.channelId).success
        ? record.channelId
        : null;
    const validRunId = EntityIdSchema.safeParse(record.runId).success ? record.runId : null;
    pending.lastChannelId = validChannelId;
    pending.lastRunId = validRunId;
    if (sourceTool !== null && sourceTool.trim().length > 0) {
      pending.lastSourceTool = sourceTool.trim();
    }

    if (pending.timer !== null) {
      clearTimeout(pending.timer);
    }
    pending.timer = setTimeout(() => {
      this.flushFilesChanged(workspaceId);
    }, WORKSPACE_FILES_CHANGED_DEBOUNCE_MS);
    pending.timer.unref?.();
  }

  flushFilesChanged(workspaceId: string, sourceRecord?: RunRecord): void {
    const pending = this.pendingByWorkspace.get(workspaceId);
    if (pending !== undefined) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      this.pendingByWorkspace.delete(workspaceId);
    }

    if (sourceRecord !== undefined) {
      sourceRecord.hasUnflushedEditTools = false;
    } else {
      for (const r of this.getRuns()) {
        if (r.workspaceId === workspaceId && r.hasUnflushedEditTools) {
          r.hasUnflushedEditTools = false;
        }
      }
    }

    if (this.isDisposed() || !EntityIdSchema.safeParse(workspaceId).success) {
      return;
    }

    const validChannelId =
      pending?.lastChannelId ??
      (sourceRecord?.channelId !== undefined &&
      sourceRecord.channelId !== null &&
      EntityIdSchema.safeParse(sourceRecord.channelId).success
        ? sourceRecord.channelId
        : null);
    const validRunId =
      pending?.lastRunId ??
      (sourceRecord !== undefined && EntityIdSchema.safeParse(sourceRecord.runId).success
        ? sourceRecord.runId
        : null);
    const paths = pending !== undefined ? [...pending.paths] : [];
    const sourceTool = pending?.lastSourceTool ?? null;

    if (pending === undefined && !sourceRecord?.hasEditTools) {
      return;
    }

    try {
      this.eventBus.publish({
        event_type: 'workspace.files_changed',
        workspace_id: workspaceId,
        channel_id: validChannelId,
        run_id: validRunId,
        payload: {
          workspaceId,
          channelId: validChannelId,
          runId: validRunId,
          paths,
          sourceTool,
        },
      });
    } catch {
      // Bus closed during shutdown; ignore best-effort file change notification.
    }
  }

  recordReferencedPaths(record: RunRecord, rawPaths: readonly string[]): void {
    for (const raw of rawPaths) {
      const trimmed = raw.trim();
      if (trimmed.length === 0 || trimmed.includes('\0')) {
        continue;
      }
      const candidate = path.isAbsolute(trimmed)
        ? path.resolve(trimmed)
        : record.effectiveCwd !== null
          ? path.resolve(record.effectiveCwd, trimmed)
          : trimmed;
      record.referencedPaths.add(candidate);
      try {
        record.referencedPaths.add(this.localFs.realpathNative(candidate));
      } catch {
        // File might not exist yet or be deleted; keep resolved path.
      }
    }
  }

  scheduleReferencedPathsGc(record: RunRecord): void {
    if (record.referencedPaths.size > 0 && record.referencedPathsGcTimer === null) {
      const gcTimer = setTimeout(() => {
        record.referencedPathsGcTimer = null;
        record.referencedPaths.clear();
      }, 15_000);
      gcTimer.unref?.();
      record.referencedPathsGcTimer = gcTimer;
    }
  }

  getActiveReferencedPaths(input: {
    readonly workspaceId: string;
    readonly channelId: string;
  }): ReadonlySet<string> {
    const result = new Set<string>();
    for (const record of this.getRuns()) {
      if (
        record.workspaceId !== input.workspaceId ||
        record.channelId !== input.channelId ||
        record.referencedPaths.size === 0
      ) {
        continue;
      }
      if (!isTerminalDriverRunStatus(record.status) || record.referencedPathsGcTimer !== null) {
        for (const p of record.referencedPaths) {
          result.add(p);
        }
      }
    }
    return result;
  }

  dispose(): void {
    for (const pending of this.pendingByWorkspace.values()) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
      }
    }
    this.pendingByWorkspace.clear();
    for (const r of this.getRuns()) {
      if (r.referencedPathsGcTimer !== null) {
        clearTimeout(r.referencedPathsGcTimer);
        r.referencedPathsGcTimer = null;
      }
      r.referencedPaths.clear();
    }
  }
}
