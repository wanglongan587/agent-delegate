import fs from 'node:fs';
import path from 'node:path';
import { getErrnoCode } from '../config/fs-security.js';

export interface ProcStatInfo {
  readonly pid: number;
  readonly comm: string;
  readonly state: string;
  readonly ppid: number;
  readonly pgrp: number;
  readonly startTicks: string;
}

/**
 * Parses `/proc/<pid>/stat` safely even when `comm` contains spaces, newlines, or multiple `)`
 * characters by anchoring on the FIRST `'('` and the LAST `')'`.
 *
 * Per Linux `proc(5)`, after `") "`:
 * - index `0` = field 3 (`state`)
 * - index `1` = field 4 (`ppid`)
 * - index `2` = field 5 (`pgrp`)
 * - index `19` = field 22 (`starttime`, clock ticks since boot, kept as unsigned decimal string)
 */
export function parseProcStat(raw: string): ProcStatInfo | null {
  if (typeof raw !== 'string' || raw.length === 0) {
    return null;
  }
  const openIdx = raw.indexOf('(');
  const closeIdx = raw.lastIndexOf(')');
  if (openIdx <= 0 || closeIdx <= openIdx) {
    return null;
  }

  const pidStr = raw.slice(0, openIdx).trim();
  if (!/^\d+$/.test(pidStr)) {
    return null;
  }
  const pid = Number(pidStr);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }

  const comm = raw.slice(openIdx + 1, closeIdx);
  const rest = raw.slice(closeIdx + 1).trim();
  if (rest.length === 0) {
    return null;
  }

  const fields = rest.split(/\s+/);
  if (fields.length < 20) {
    return null;
  }

  const state = fields[0];
  const ppidRaw = fields[1];
  const pgrpRaw = fields[2];
  const startTicks = fields[19];

  if (
    state === undefined ||
    state.length !== 1 ||
    ppidRaw === undefined ||
    !/^-?\d+$/.test(ppidRaw) ||
    pgrpRaw === undefined ||
    !/^-?\d+$/.test(pgrpRaw) ||
    startTicks === undefined ||
    !/^\d+$/.test(startTicks)
  ) {
    return null;
  }

  const ppid = Number(ppidRaw);
  const pgrp = Number(pgrpRaw);
  if (!Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgrp)) {
    return null;
  }

  return {
    pid,
    comm,
    state,
    ppid,
    pgrp,
    startTicks,
  };
}

export function isDeadProcState(state: string): boolean {
  return state === 'Z' || state === 'X' || state === 'x';
}

export function readProcStat(pid: number, procRoot = '/proc'): ProcStatInfo | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    return parseProcStat(raw);
  } catch {
    return null;
  }
}

export function readBootId(bootIdPath = '/proc/sys/kernel/random/boot_id'): string | null {
  try {
    const trimmed = fs.readFileSync(bootIdPath, 'utf8').trim().toLowerCase();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function readTaskChildren(pid: number, procRoot: string): number[] {
  const result: number[] = [];
  const taskDir = path.join(procRoot, String(pid), 'task');
  let tids: string[];
  try {
    tids = fs.readdirSync(taskDir);
  } catch {
    return result;
  }
  for (const tid of tids) {
    try {
      const raw = fs.readFileSync(path.join(taskDir, tid, 'children'), 'utf8').trim();
      if (raw.length === 0) {
        continue;
      }
      for (const token of raw.split(/\s+/)) {
        if (/^\d+$/.test(token)) {
          const childPid = Number(token);
          if (Number.isSafeInteger(childPid) && childPid > 1) {
            result.push(childPid);
          }
        }
      }
    } catch {
      // Task may have exited concurrently.
    }
  }
  return result;
}

/**
 * Discovers all live descendant PIDs of `rootPid` on Linux by taking the BFS union of
 * `/proc/<pid>/task/<tid>/children` and `/proc/<pid>/stat` `ppid` edges, excluding `rootPid`
 * and dead (`Z`/`X`/`x`) processes.
 */
export function listProcDescendants(rootPid: number, procRoot = '/proc'): number[] {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) {
    return [];
  }

  const childrenByPpid = new Map<number, Set<number>>();
  const stateByPid = new Map<number, string>();

  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = Number(entry);
    const stat = readProcStat(pid, procRoot);
    if (stat === null) {
      continue;
    }
    stateByPid.set(pid, stat.state);
    let bucket = childrenByPpid.get(stat.ppid);
    if (bucket === undefined) {
      bucket = new Set<number>();
      childrenByPpid.set(stat.ppid, bucket);
    }
    bucket.add(pid);
  }

  const visited = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  const descendants: number[] = [];

  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) {
      break;
    }

    const candidates = new Set<number>(childrenByPpid.get(current) ?? []);
    for (const childPid of readTaskChildren(current, procRoot)) {
      candidates.add(childPid);
    }

    for (const childPid of candidates) {
      if (visited.has(childPid) || childPid <= 1) {
        continue;
      }
      visited.add(childPid);

      let state = stateByPid.get(childPid);
      if (state === undefined) {
        const stat = readProcStat(childPid, procRoot);
        if (stat === null) {
          continue;
        }
        state = stat.state;
        stateByPid.set(childPid, state);
      }

      queue.push(childPid);
      if (!isDeadProcState(state)) {
        descendants.push(childPid);
      }
    }
  }

  return descendants;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return getErrnoCode(err) === 'EPERM';
  }
}

export function readCurrentProcessPgid(procRoot = '/proc'): number | null {
  if (process.platform === 'linux') {
    const stat = readProcStat(process.pid, procRoot);
    if (stat !== null && stat.pgrp > 0) {
      return stat.pgrp;
    }
  }
  return null;
}

/**
 * Validates that a numeric timeout/grace argument is finite (rejecting `NaN`, `Infinity`, `-Infinity`).
 */
export function assertFiniteNumber(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number (received ${String(value)}).`);
  }
  return value;
}

/**
 * Lists all live (non-zombie, non-dead) PIDs belonging to process group `pgid` on Linux
 * by scanning `/proc/[0-9]*\/stat`. Accurately ignores zombie group leaders while detecting
 * any surviving live subchildren still executing in `pgid`.
 */
export function listProcGroupMembers(pgid: number, procRoot = '/proc'): number[] {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) {
    return [];
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }

  const members: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = Number(entry);
    const stat = readProcStat(pid, procRoot);
    if (stat !== null && stat.pgrp === pgid && !isDeadProcState(stat.state)) {
      members.push(pid);
    }
  }
  return members;
}

export interface HasLiveProcessGroupMembersOptions {
  platform?: NodeJS.Platform;
  procRoot?: string;
  listProcGroupMembersFn?: (pgid: number) => number[];
  signalZeroFn?: (pid: number) => boolean;
}

/**
 * Returns `true` if POSIX process group `pgid` currently has at least one live (non-dead) member.
 * On Linux uses `/proc/[0-9]*\/stat` (ignoring zombies); on non-Linux POSIX falls back to `kill(-pgid, 0)`.
 */
export function hasLiveProcessGroupMembers(
  pgid: number,
  options: HasLiveProcessGroupMembersOptions = {},
): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) {
    return false;
  }

  if (options.listProcGroupMembersFn !== undefined) {
    return options.listProcGroupMembersFn(pgid).length > 0;
  }

  const platform = options.platform ?? process.platform;
  if (platform === 'linux') {
    return listProcGroupMembers(pgid, options.procRoot ?? '/proc').length > 0;
  }
  if (platform === 'win32') {
    return false;
  }

  if (options.signalZeroFn !== undefined) {
    return options.signalZeroFn(-pgid);
  }

  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return getErrnoCode(err) === 'EPERM';
  }
}
