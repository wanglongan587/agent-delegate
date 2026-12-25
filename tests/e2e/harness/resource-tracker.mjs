import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collectDescendantPids,
  isProcessFullyReaped,
  readProcStat,
  sleep,
} from './proc-inspector.mjs';

const ACTIVE_TRACKERS = new Set();
let hooksInstalled = false;

function restoreWritableRecursive(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try {
      fs.chmodSync(targetPath, 0o700);
    } catch {}
    let entries = [];
    try {
      entries = fs.readdirSync(targetPath);
    } catch {
      return;
    }
    for (const entry of entries) {
      restoreWritableRecursive(path.join(targetPath, entry));
    }
  } else {
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {}
  }
}

function getOwnPgid() {
  return readProcStat(process.pid)?.pgid ?? null;
}

function canSignalPgid(pgid, targetPid = null) {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) {
    return false;
  }
  const ownPgid = getOwnPgid();
  if (ownPgid !== null && pgid === ownPgid) {
    return false;
  }
  if (targetPid !== null && isProcessFullyReaped(targetPid) && pgid !== targetPid) {
    return false;
  }
  return true;
}

function safeKill(pid, signal) {
  if (!Number.isInteger(pid) || pid === 0 || Math.abs(pid) === 1 || Math.abs(pid) === process.pid) {
    return;
  }
  if (pid < 0) {
    const ownPgid = getOwnPgid();
    if (ownPgid !== null && Math.abs(pid) === ownPgid) {
      return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Ignore ESRCH / EPERM on already-exited targets.
  }
}

export async function killProcessTree(pid, { pgid = null, graceMs = 1200 } = {}) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return;

  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(numericPid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && !isProcessFullyReaped(numericPid)) {
      await sleep(25);
    }
    return;
  }

  const knownPids = new Set([numericPid]);
  const expandKnownPids = () => {
    for (const p of [...knownPids]) {
      for (const d of collectDescendantPids(p)) {
        knownPids.add(d);
      }
    }
  };
  expandKnownPids();

  if (canSignalPgid(pgid, numericPid)) {
    safeKill(-pgid, 'SIGTERM');
  }
  for (const descPid of [...knownPids].filter((p) => p !== numericPid).reverse()) {
    safeKill(descPid, 'SIGTERM');
  }
  safeKill(numericPid, 'SIGTERM');

  const termDeadline = Date.now() + graceMs;
  while (Date.now() < termDeadline) {
    expandKnownPids();
    const allGone = [...knownPids].every((p) => isProcessFullyReaped(p));
    if (allGone) {
      return;
    }
    await sleep(25);
  }

  expandKnownPids();
  if (canSignalPgid(pgid, numericPid)) {
    safeKill(-pgid, 'SIGKILL');
  }
  for (const target of [...knownPids].reverse()) {
    safeKill(target, 'SIGKILL');
  }

  const killDeadline = Date.now() + 1500;
  while (Date.now() < killDeadline) {
    const prevSize = knownPids.size;
    expandKnownPids();
    if (knownPids.size > prevSize) {
      for (const target of [...knownPids].reverse()) {
        safeKill(target, 'SIGKILL');
      }
    }
    const allGone = [...knownPids].every((p) => isProcessFullyReaped(p));
    if (allGone) break;
    await sleep(25);
  }
}

function installGlobalEmergencyHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.once('exit', () => {
    for (const tracker of [...ACTIVE_TRACKERS]) {
      tracker.cleanupSyncEmergency();
    }
  });
}

export class ResourceTracker {
  constructor(label = 'e2e') {
    this.label = label;
    this.processes = new Map();
    this.sockets = new Set();
    this.closables = new Set();
    this.databases = new Set();
    this.tempDirs = new Set();
    this.disposed = false;
    installGlobalEmergencyHooks();
    ACTIVE_TRACKERS.add(this);
  }

  trackProcess(child, { pgid = null, label = '' } = {}) {
    if (child && Number.isInteger(child.pid) && child.pid > 0) {
      this.processes.set(child.pid, {
        child,
        pgid: Number.isInteger(pgid) && pgid > 0 ? pgid : null,
        label,
      });
    }
    return child;
  }

  trackPid(pid, pgid = null, label = '') {
    const numericPid = Number(pid);
    if (Number.isInteger(numericPid) && numericPid > 0) {
      this.processes.set(numericPid, {
        child: null,
        pgid: Number.isInteger(pgid) && pgid > 0 ? pgid : null,
        label,
      });
    }
    return numericPid;
  }

  trackSocket(socket) {
    if (socket) {
      this.sockets.add(socket);
      socket.once?.('close', () => {
        this.sockets.delete(socket);
      });
    }
    return socket;
  }

  trackClosable(closable) {
    if (closable) {
      this.closables.add(closable);
    }
    return closable;
  }

  trackDatabase(db) {
    if (db) {
      this.databases.add(db);
    }
    return db;
  }

  trackTempDir(dirPath) {
    if (dirPath) {
      this.tempDirs.add(dirPath);
    }
    return dirPath;
  }

  async killProcessTree(pid, opts = {}) {
    const numericPid = Number(pid);
    if (!Number.isInteger(numericPid) || numericPid <= 0) return;
    const meta = this.processes.get(numericPid);
    const effectivePgid = opts.pgid !== undefined ? opts.pgid : meta?.pgid ?? null;
    await killProcessTree(numericPid, { ...opts, pgid: effectivePgid });
    this.processes.delete(numericPid);
  }

  async cleanup() {
    if (this.disposed) return;
    this.disposed = true;
    ACTIVE_TRACKERS.delete(this);

    for (const socket of [...this.sockets]) {
      try {
        socket.destroy();
      } catch {}
    }
    this.sockets.clear();

    for (const closable of [...this.closables]) {
      try {
        await closable.close?.();
      } catch {}
    }
    this.closables.clear();

    for (const [pid, meta] of [...this.processes.entries()]) {
      await this.killProcessTree(pid, { pgid: meta.pgid, graceMs: 1200 });
    }
    this.processes.clear();

    for (const db of [...this.databases]) {
      try {
        db.close();
      } catch {}
    }
    this.databases.clear();

    for (const dirPath of [...this.tempDirs]) {
      restoreWritableRecursive(dirPath);
      try {
        fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
      } catch {}
    }
    this.tempDirs.clear();
  }

  cleanupSyncEmergency() {
    if (this.disposed) return;
    this.disposed = true;
    ACTIVE_TRACKERS.delete(this);

    for (const socket of [...this.sockets]) {
      try {
        socket.destroy();
      } catch {}
    }
    this.sockets.clear();

    for (const [pid, meta] of [...this.processes.entries()]) {
      const knownPids = new Set([pid, ...collectDescendantPids(pid)]);
      for (const p of [...knownPids]) {
        for (const d of collectDescendantPids(p)) {
          knownPids.add(d);
        }
      }
      if (canSignalPgid(meta.pgid, pid)) {
        safeKill(-meta.pgid, 'SIGKILL');
      }
      for (const target of [...knownPids].reverse()) {
        safeKill(target, 'SIGKILL');
      }
    }
    this.processes.clear();

    for (const db of [...this.databases]) {
      try {
        db.close();
      } catch {}
    }
    this.databases.clear();

    for (const dirPath of [...this.tempDirs]) {
      restoreWritableRecursive(dirPath);
      try {
        fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      } catch {}
    }
    this.tempDirs.clear();
  }
}

export function snapshotE2ETempDirs(prefix = 'ad-e2e-') {
  try {
    return fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith(prefix))
      .sort();
  } catch {
    return [];
  }
}
