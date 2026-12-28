import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function eventually(
  fn,
  { timeoutMs = 5000, intervalMs = 35, message = 'Condition did not settle before timeout' } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  let lastVal;
  while (Date.now() <= deadline) {
    try {
      lastVal = await fn();
      if (lastVal) {
        return lastVal;
      }
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() + intervalMs > deadline) break;
    await sleep(intervalMs);
  }
  try {
    lastVal = await fn();
    if (lastVal) return lastVal;
  } catch (err) {
    lastErr = err;
  }
  const resolvedMessage = typeof message === 'function' ? message() : message;
  if (lastErr) {
    const wrapped = new assert.AssertionError({
      message: `${resolvedMessage}: ${lastErr.message || String(lastErr)}`,
      actual: lastErr.actual,
      expected: lastErr.expected,
    });
    throw wrapped;
  }
  throw new assert.AssertionError({
    message: resolvedMessage,
    actual: lastVal,
    expected: true,
  });
}

export function readLinuxBootId() {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * Parses `/proc/<pid>/stat` safely using `lastIndexOf(') ')` so embedded spaces
 * or parentheses inside `comm` never shift field indices.
 * After `) `:
 *   fields[0]  = state ('R', 'S', 'D', 'Z', 'T', 'X', ...)
 *   fields[1]  = ppid
 *   fields[2]  = pgrp
 *   fields[3]  = session
 *   fields[19] = starttime (22nd overall /proc/pid/stat field, clock ticks since boot)
 */
export function readProcStat(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) {
    return null;
  }
  let raw;
  try {
    raw = fs.readFileSync(`/proc/${numericPid}/stat`, 'utf8');
  } catch {
    return null;
  }
  const openIdx = raw.indexOf('(');
  const closeIdx = raw.lastIndexOf(') ');
  if (openIdx < 0 || closeIdx < 0 || closeIdx <= openIdx) {
    return null;
  }
  const comm = raw.slice(openIdx + 1, closeIdx);
  const fields = raw
    .slice(closeIdx + 2)
    .trim()
    .split(/\s+/);
  if (fields.length < 20) {
    return null;
  }
  const state = fields[0];
  return {
    pid: numericPid,
    comm,
    state,
    ppid: Number(fields[1]),
    pgid: Number(fields[2]),
    sid: Number(fields[3]),
    startTicks: fields[19],
    isZombieOrDead: state === 'Z' || state === 'X' || state === 'x',
  };
}

export function readProcStartTicks(pid) {
  const stat = readProcStat(pid);
  return stat ? stat.startTicks : null;
}

export function isProcessAlive(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return false;
  const stat = readProcStat(numericPid);
  if (stat) {
    return !stat.isZombieOrDead;
  }
  try {
    process.kill(numericPid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isProcessFullyReaped(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return true;
  const stat = readProcStat(numericPid);
  if (stat !== null) {
    return false;
  }
  try {
    process.kill(numericPid, 0);
    return false;
  } catch (err) {
    return err && err.code === 'ESRCH';
  }
}

export function collectDescendantPids(rootPid) {
  const numericRoot = Number(rootPid);
  if (!Number.isInteger(numericRoot) || numericRoot <= 0) return [];

  const childrenByPpid = new Map();
  const addEdge = (ppid, cpid) => {
    if (!Number.isInteger(ppid) || !Number.isInteger(cpid) || cpid <= 0 || cpid === ppid) return;
    let set = childrenByPpid.get(ppid);
    if (!set) {
      set = new Set();
      childrenByPpid.set(ppid, set);
    }
    set.add(cpid);
  };

  let procEntries;
  try {
    procEntries = fs.readdirSync('/proc');
  } catch {
    return [];
  }

  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const stat = readProcStat(pid);
    if (stat && stat.ppid > 0) {
      addEdge(stat.ppid, pid);
    }
    try {
      const tasksDir = `/proc/${pid}/task`;
      const tids = fs.readdirSync(tasksDir);
      for (const tid of tids) {
        const rawChildren = fs.readFileSync(`${tasksDir}/${tid}/children`, 'utf8').trim();
        if (!rawChildren) continue;
        for (const tok of rawChildren.split(/\s+/)) {
          const childPid = Number(tok);
          if (Number.isInteger(childPid) && childPid > 0) {
            addEdge(pid, childPid);
          }
        }
      }
    } catch {
      // Process or thread exited mid-scan; ignore safely.
    }
  }

  const descendants = [];
  const visited = new Set([numericRoot]);
  const queue = [numericRoot];
  while (queue.length > 0) {
    const cur = queue.shift();
    const kids = childrenByPpid.get(cur);
    if (!kids) continue;
    for (const kid of kids) {
      if (!visited.has(kid)) {
        visited.add(kid);
        descendants.push(kid);
        queue.push(kid);
      }
    }
  }
  return descendants;
}

export function findZombieDescendants(rootPid) {
  const candidates = [Number(rootPid), ...collectDescendantPids(rootPid)];
  const zombies = [];
  for (const pid of candidates) {
    const stat = readProcStat(pid);
    if (stat && stat.state === 'Z') {
      zombies.push(stat);
    }
  }
  return zombies;
}

/**
 * Spawns a harmless sleeper Node child process that records whether any termination
 * signal (`SIGTERM`, `SIGINT`, `SIGHUP`) was ever delivered to it.
 * Used by F8 PID-reuse safety tests to prove innocent live processes are NEVER signaled.
 */
export async function spawnInnocentProcess({ tempDir, tracker, execPath = process.execPath } = {}) {
  const signalLogPath = tempDir
    ? path.join(tempDir, `innocent-sig-${Date.now()}-${Math.random().toString(16).slice(2)}.log`)
    : null;
  const script = `
    const fs = require('node:fs');
    const logPath = process.env.INNOCENT_SIG_LOG || '';
    const record = (sig) => {
      if (logPath) {
        try { fs.appendFileSync(logPath, sig + '\\n'); } catch {}
      }
    };
    process.on('SIGTERM', () => record('SIGTERM'));
    process.on('SIGINT', () => record('SIGINT'));
    process.on('SIGHUP', () => record('SIGHUP'));
    process.stdout.write('READY\\n');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(execPath, ['-e', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
    detached: true,
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      ...(signalLogPath ? { INNOCENT_SIG_LOG: signalLogPath } : {}),
    },
  });
  child.unref();

  if (tracker) {
    tracker.trackProcess(child, { pgid: child.pid, label: 'innocent-sleeper' });
  }

  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Timed out waiting for innocent sleeper READY')),
      5000,
    );
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.includes('READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`Innocent sleeper exited prematurely (code=${code}, sig=${sig})`));
    });
  });

  const stat = readProcStat(child.pid);
  const bootId = readLinuxBootId();

  return {
    child,
    pid: child.pid,
    pgid: stat?.pgid ?? child.pid,
    startTicks: stat?.startTicks ?? null,
    bootId,
    signalLogPath,
    isAlive() {
      return isProcessAlive(child.pid);
    },
    wasSignaled() {
      if (!signalLogPath || !fs.existsSync(signalLogPath)) return false;
      return fs.readFileSync(signalLogPath, 'utf8').trim().length > 0;
    },
    async stop() {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {}
      await eventually(() => isProcessFullyReaped(child.pid), {
        timeoutMs: 2000,
        intervalMs: 20,
        message: `Failed to reap innocent process ${child.pid}`,
      });
    },
  };
}
