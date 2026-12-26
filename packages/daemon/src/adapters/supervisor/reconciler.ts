import type { ProcessBackend, ProcessRunRecord, ProcessRunStatus } from '@agent-delegate/contracts';
import type { EventsLogRepositoryPort as EventsLogRepository } from '../../ports/repositories.js';
import type { ProcessRunsRepositoryPort as ProcessRunsRepository } from '../../ports/repositories.js';
import {
  assertFiniteNumber,
  hasLiveProcessGroupMembers,
  isDeadProcState,
  isPidAlive,
  listProcDescendants,
  type ProcStatInfo,
  readBootId,
  readCurrentProcessPgid,
  readProcStat,
} from '../../config/proc-identity.js';
import { stopSubreaperTree } from './subreaper.js';
import {
  inspectSystemdUnit,
  stopSystemdUnit,
  type SystemdUnitState,
} from './systemd.js';

export type ReconcileAction =
  | 'missing_pid'
  | 'boot_id_mismatch'
  | 'already_exited'
  | 'zombie'
  | 'pid_recycled'
  | 'unverifiable_identity'
  | 'reaped_orphan'
  | 'reaped_systemd_unit';

export interface ReconciledRunSummary {
  readonly runId: string;
  readonly backend: ProcessBackend;
  readonly previousStatus: ProcessRunStatus;
  readonly newStatus: 'failed' | 'stopped';
  readonly pid: number | null;
  readonly systemdUnit: string | null;
  readonly action: ReconcileAction;
  readonly signaled: boolean;
  readonly finishedAt: string;
}

export interface ReconcilerDeps {
  platform?: NodeJS.Platform;
  currentPid?: number;
  currentPgid?: number | null;
  readBootIdFn?: () => string | null;
  readProcStatFn?: (pid: number) => ProcStatInfo | null;
  listDescendantsFn?: (pid: number) => number[];
  listProcGroupMembersFn?: (pgid: number) => number[];
  isPidAliveFn?: (pid: number) => boolean;
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
  inspectSystemdUnitFn?: (unitName: string) => Promise<SystemdUnitState | null>;
  stopSystemdUnitFn?: (
    unitName: string,
    graceMs: number,
  ) => Promise<{ escalatedToKill: boolean }>;
  nowFn?: () => string;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface ReconcileProcessRunsOptions {
  processRunsRepo: ProcessRunsRepository;
  eventsRepo?: EventsLogRepository;
  graceMs?: number;
  onReconciled?: (summary: ReconciledRunSummary) => void | Promise<void>;
  deps?: ReconcilerDeps;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function safeKill(
  killFn: (pid: number, signal: NodeJS.Signals) => void,
  pid: number,
  signal: NodeJS.Signals,
): void {
  try {
    killFn(pid, signal);
  } catch {
    // Ignore ESRCH / EPERM.
  }
}

function classifyUnreapedIdentity(
  pid: number,
  readProcStatFn: (pid: number) => ProcStatInfo | null,
): ReconcileAction {
  const postStat = readProcStatFn(pid);
  if (postStat === null) {
    return 'already_exited';
  }
  if (isDeadProcState(postStat.state)) {
    return 'zombie';
  }
  return 'pid_recycled';
}

async function reapVerifiedProcessGroupOrTree(
  row: ProcessRunRecord,
  initialStat: ProcStatInfo,
  graceMs: number,
  deps: {
    currentPid: number;
    currentPgid: number | null;
    readProcStatFn: (pid: number) => ProcStatInfo | null;
    listDescendantsFn: (pid: number) => number[];
    hasLiveGroupMembersFn: (pgid: number) => boolean;
    killFn: (pid: number, signal: NodeJS.Signals) => void;
    sleepFn: (ms: number) => Promise<void>;
  },
): Promise<boolean> {
  const pid = row.pid!;
  const expectedStartTicks = row.processStartTicks!;

  const verifyStillSame = (): boolean => {
    const cur = deps.readProcStatFn(pid);
    return cur !== null && !isDeadProcState(cur.state) && cur.startTicks === expectedStartTicks;
  };

  // Identity MUST pass before ANY signal is sent (preserves 100% PID-reuse safety).
  if (!verifyStillSame()) {
    return false;
  }

  const canSignalProcessGroup =
    row.pgid !== null &&
    row.pgid === pid &&
    initialStat.pgrp === pid &&
    row.pgid > 1 &&
    row.pgid !== deps.currentPgid;

  const descendantsBeforeTerm = deps.listDescendantsFn(pid);
  if (!verifyStillSame()) {
    return false;
  }

  if (canSignalProcessGroup) {
    safeKill(deps.killFn, -row.pgid!, 'SIGTERM');
  } else {
    safeKill(deps.killFn, pid, 'SIGTERM');
  }
  for (const descPid of descendantsBeforeTerm) {
    if (descPid > 1 && descPid !== deps.currentPid) {
      safeKill(deps.killFn, descPid, 'SIGTERM');
    }
  }

  // Once SIGTERM was sent to a verified -pgid, POSIX prevents the kernel from recycling that PGID
  // while any process belongs to it. Keep monitoring -pgid even if the group leader exits first on
  // SIGTERM while SIGTERM-ignoring subchildren survive in the same pgid, and latch once -pgid empties.
  const deadline = Date.now() + Math.max(0, Math.floor(graceMs));
  let pgidEmptied = !canSignalProcessGroup;
  for (;;) {
    const stillTarget = verifyStillSame();
    const liveDesc = stillTarget ? deps.listDescendantsFn(pid) : [];
    const liveGroup = !pgidEmptied && deps.hasLiveGroupMembersFn(row.pgid!);
    if (!liveGroup) {
      pgidEmptied = true;
    }
    if (!stillTarget && liveDesc.length === 0 && !liveGroup) {
      return true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await deps.sleepFn(Math.min(remaining, 25));
  }

  const stillTargetAtKill = verifyStillSame();
  const liveGroupAtKill = !pgidEmptied && deps.hasLiveGroupMembersFn(row.pgid!);
  if (!liveGroupAtKill) {
    pgidEmptied = true;
  }

  if (liveGroupAtKill || stillTargetAtKill) {
    if (liveGroupAtKill) {
      safeKill(deps.killFn, -row.pgid!, 'SIGKILL');
    }
    if (stillTargetAtKill) {
      const liveDescAtKill = deps.listDescendantsFn(pid);
      if (!liveGroupAtKill) {
        safeKill(deps.killFn, pid, 'SIGKILL');
      }
      for (const descPid of liveDescAtKill) {
        if (descPid > 1 && descPid !== deps.currentPid) {
          safeKill(deps.killFn, descPid, 'SIGKILL');
        }
      }
    }

    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline) {
      const stillAliveLeader = verifyStillSame();
      const stillAliveGroup = !pgidEmptied && deps.hasLiveGroupMembersFn(row.pgid!);
      if (!stillAliveGroup) {
        pgidEmptied = true;
      }
      if (!stillAliveLeader && !stillAliveGroup) {
        break;
      }
      await deps.sleepFn(20);
    }
  }
  return true;
}

/**
 * Reconciles all non-terminal `process_runs` rows at daemon startup using the 9-case fail-safe
 * identity verification matrix. Guarantees that recycled PIDs, rebooted rows, zombies, and
 * unverifiable processes NEVER receive any OS signal.
 */
export async function reconcileProcessRuns(
  options: ReconcileProcessRunsOptions,
): Promise<ReconciledRunSummary[]> {
  const deps = options.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const currentPid = deps.currentPid ?? process.pid;
  const currentPgid = deps.currentPgid !== undefined ? deps.currentPgid : readCurrentProcessPgid();
  const readBootIdFn = deps.readBootIdFn ?? (() => readBootId());
  const readProcStatFn = deps.readProcStatFn ?? ((pid: number) => readProcStat(pid));
  const listDescendantsFn = deps.listDescendantsFn ?? ((pid: number) => listProcDescendants(pid));
  const isPidAliveFn = deps.isPidAliveFn ?? isPidAlive;
  const killFn = deps.killFn ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const inspectSystemdUnitFn =
    deps.inspectSystemdUnitFn ?? ((unitName: string) => inspectSystemdUnit(unitName));
  const stopSystemdUnitFn =
    deps.stopSystemdUnitFn ??
    ((unitName: string, graceMs: number) => stopSystemdUnit(unitName, graceMs));
  const nowFn = deps.nowFn ?? (() => new Date().toISOString());
  const sleepFn = deps.sleepFn ?? defaultSleep;
  const rawGraceMs =
    options.graceMs !== undefined ? assertFiniteNumber(options.graceMs, 'graceMs') : 3000;
  const graceMs = Math.max(0, Math.floor(rawGraceMs));

  const hasLiveGroupMembersFn = (pgid: number): boolean => {
    if (deps.listProcGroupMembersFn !== undefined) {
      return deps.listProcGroupMembersFn(pgid).length > 0;
    }
    if (deps.readProcStatFn !== undefined) {
      // Avoid reading live host /proc when unit tests inject a mocked readProcStatFn.
      const s = deps.readProcStatFn(pgid);
      return s !== null && !isDeadProcState(s.state) && s.pgrp === pgid;
    }
    return hasLiveProcessGroupMembers(pgid, { platform });
  };

  const nonTerminalRuns = options.processRunsRepo.listNonTerminal();
  if (nonTerminalRuns.length === 0) {
    return [];
  }

  const currentBootId = readBootIdFn();
  const summaries: ReconciledRunSummary[] = [];

  for (const row of nonTerminalRuns) {
    const newStatus: 'failed' | 'stopped' = row.stopRequested ? 'stopped' : 'failed';
    let action: ReconcileAction;
    let signaled = false;

    // Case 1: Missing both PID and systemdUnit -> never signal
    if (row.pid === null && row.systemdUnit === null) {
      action = 'missing_pid';
    }
    // Case 2: Boot ID mismatch (host rebooted since spawn) -> never signal
    else if (
      row.bootId !== null &&
      currentBootId !== null &&
      row.bootId.toLowerCase() !== currentBootId.toLowerCase()
    ) {
      action = 'boot_id_mismatch';
    }
    // Case 3: Systemd backend with unit name -> inspect unit state; reap ONLY if active
    else if (row.backend === 'systemd' && row.systemdUnit !== null) {
      const unitState = await inspectSystemdUnitFn(row.systemdUnit);
      if (unitState !== null && unitState.isActive) {
        await stopSystemdUnitFn(row.systemdUnit, graceMs);
        action = 'reaped_systemd_unit';
        signaled = true;
      } else {
        action = 'already_exited';
      }
    }
    // Case 4: Self-PID guard (daemon itself recycled the PID) -> never signal
    else if (row.pid !== null && row.pid === currentPid) {
      action = 'pid_recycled';
    } else if (row.pid === null) {
      action = 'missing_pid';
    } else if (platform === 'linux') {
      // Linux /proc identity verification
      const stat = readProcStatFn(row.pid);
      // Case 5: Process already exited
      if (stat === null) {
        action = 'already_exited';
      }
      // Case 6: Zombie or dead state -> never signal
      else if (isDeadProcState(stat.state)) {
        action = 'zombie';
      }
      // Case 7: Recycled PID (starttime mismatch) -> NEVER signal!
      else if (row.processStartTicks !== null && stat.startTicks !== row.processStartTicks) {
        action = 'pid_recycled';
      }
      // Case 8: Unverifiable identity (missing bootId or startTicks) -> fail-safe, NEVER signal!
      else if (row.bootId === null || currentBootId === null || row.processStartTicks === null) {
        action = 'unverifiable_identity';
      }
      // Case 9: Exact verified (bootId, startTicks) match -> TOCTOU-safe reap
      else {
        const expectedTicks = row.processStartTicks;
        const verifyIdentity = (): boolean => {
          const cur = readProcStatFn(row.pid!);
          return cur !== null && !isDeadProcState(cur.state) && cur.startTicks === expectedTicks;
        };

        if (row.backend === 'subreaper') {
          if (verifyIdentity()) {
            const stopRes = await stopSubreaperTree(row.pid, graceMs, {
              failsafeMs: Math.min(1500, Math.max(300, graceMs)),
              verifyIdentity,
              killFn,
              listDescendantsFn,
              readProcStatFn,
              currentPgid,
              isAliveFn: (pid) => {
                const cur = readProcStatFn(pid);
                return cur !== null && !isDeadProcState(cur.state);
              },
              sleepFn,
            });
            if (stopRes.signaled) {
              action = 'reaped_orphan';
              signaled = true;
            } else {
              action = classifyUnreapedIdentity(row.pid, readProcStatFn);
              signaled = false;
            }
          } else {
            action = classifyUnreapedIdentity(row.pid, readProcStatFn);
          }
        } else {
          const didSignal = await reapVerifiedProcessGroupOrTree(row, stat, graceMs, {
            currentPid,
            currentPgid,
            readProcStatFn,
            listDescendantsFn,
            hasLiveGroupMembersFn,
            killFn,
            sleepFn,
          });
          if (didSignal) {
            action = 'reaped_orphan';
            signaled = true;
          } else {
            action = classifyUnreapedIdentity(row.pid, readProcStatFn);
            signaled = false;
          }
        }
      }
    } else {
      // Non-Linux POSIX: cannot verify /proc starttime -> fail-safe (zero signals)
      action = isPidAliveFn(row.pid) ? 'unverifiable_identity' : 'already_exited';
    }

    const finishedAt = nowFn();
    const updated = options.processRunsRepo.markFinished(row.id, {
      status: newStatus,
      finishedAt,
    });

    if (updated === null) {
      // Row was already transitioned to terminal concurrently.
      continue;
    }

    const summary: ReconciledRunSummary = {
      runId: row.id,
      backend: row.backend,
      previousStatus: row.status,
      newStatus,
      pid: row.pid,
      systemdUnit: row.systemdUnit,
      action,
      signaled,
      finishedAt,
    };

    if (options.eventsRepo !== undefined) {
      options.eventsRepo.append({
        event_type: 'process.reconciled',
        run_id: row.id,
        created_at: finishedAt,
        payload: {
          runId: summary.runId,
          backend: summary.backend,
          previousStatus: summary.previousStatus,
          newStatus: summary.newStatus,
          pid: summary.pid,
          systemdUnit: summary.systemdUnit,
          action: summary.action,
          signaled: summary.signaled,
          finishedAt: summary.finishedAt,
        },
      });
    }

    if (options.onReconciled !== undefined) {
      await options.onReconciled(summary);
    }

    summaries.push(summary);
  }

  return summaries;
}
