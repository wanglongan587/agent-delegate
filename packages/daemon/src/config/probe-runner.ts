import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { listProcDescendants, readCurrentProcessPgid, readProcStat } from './proc-identity.js';
import { stopWin32ProcessTree } from './process-tree-stopper.js';
import { resolveSpawnTarget } from './win32-spawn.js';

export type ProbeCliVersionResult =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly version: null; readonly error: string; readonly code: string };

export interface ProbeCliVersionOptions {
  readonly binary: string;
  readonly args?: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  /**
   * Optional cancellation signal. When aborted, the probe child is killed promptly (Node's
   * execFile `signal` support) and the probe resolves `{ ok:false, code:'ABORTED' }` — probes
   * are best-effort diagnostics and never throw. When omitted, an ambient signal installed via
   * `withProbeAbortSignal` (e.g. by DoctorService for a superseded scan) is used if present.
   */
  readonly signal?: AbortSignal;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

/**
 * Ambient probe-cancellation context. `DoctorService` runs a scan's probe round inside
 * `withProbeAbortSignal(signal, ...)` so that EVERY `probeCliVersion` child spawned by any
 * driver during that round can be killed when the scan is superseded — without changing the
 * frozen `DriverProbeOptions` contract or any driver's probe() call sites.
 */
const probeAbortContext = new AsyncLocalStorage<AbortSignal>();

/** Runs `fn` with an ambient probe-abort signal visible to every `probeCliVersion` / `runProbeCommand` it spawns. */
export function withProbeAbortSignal<T>(signal: AbortSignal, fn: () => T): T {
  return probeAbortContext.run(signal, fn);
}

/** Returns the ambient probe-cancellation signal installed by `withProbeAbortSignal`, if any. */
export function getAmbientProbeAbortSignal(): AbortSignal | undefined {
  return probeAbortContext.getStore();
}

interface ActiveProbeEntry {
  readonly teardown: () => Promise<void>;
}

const activeProbesBySignal = new WeakMap<AbortSignal, Set<ActiveProbeEntry>>();
const activeProbeTeardownsBySignal = new WeakMap<AbortSignal, Set<Promise<void>>>();

function registerSignalProbe(signal: AbortSignal, entry: ActiveProbeEntry): () => void {
  let set = activeProbesBySignal.get(signal);
  if (set === undefined) {
    set = new Set();
    activeProbesBySignal.set(signal, set);
  }
  set.add(entry);
  return () => {
    set?.delete(entry);
  };
}

function trackSignalTeardown(signal: AbortSignal, p: Promise<void>): void {
  let set = activeProbeTeardownsBySignal.get(signal);
  if (set === undefined) {
    set = new Set();
    activeProbeTeardownsBySignal.set(signal, set);
  }
  const tracked = p.finally(() => {
    set?.delete(tracked);
  });
  set.add(tracked);
}

/**
 * Terminates and awaits reaping of all active probe child process trees associated with
 * `signal` (bounded by `timeoutMs`). Used by `DoctorService.dispose()` and
 * `ModelProbeService.dispose()` so hung probes never outlive daemon shutdown.
 */
export async function awaitAbortedProbes(signal: AbortSignal, timeoutMs: number = 2000): Promise<void> {
  const entries = Array.from(activeProbesBySignal.get(signal) ?? []);
  const entryPromises = entries.map((entry) => entry.teardown());
  const inFlightTeardowns = Array.from(activeProbeTeardownsBySignal.get(signal) ?? []);
  const all = [...entryPromises, ...inFlightTeardowns];
  if (all.length === 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(all),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface RunProbeCommandOptions {
  readonly binary: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface RunProbeCommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: string;
  readonly error?: string;
}

function errnoCodeOf(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { readonly code?: unknown }).code;
    if (typeof code === 'string') {
      return code;
    }
  }
  return undefined;
}

const DEFAULT_PROBE_MAX_BYTES = 1024 * 1024;
const PROBE_KILL_SETTLE_GRACE_MS = 1500;

/**
 * Runs a diagnostic probe subprocess with bounded stdout/stderr, timeout, and abort-signal
 * cancellation (including ambient `probeAbortContext`). On `win32`, terminates the full child
 * process tree via `stopWin32ProcessTree` so `.cmd`/wrapper grandchildren never linger past
 * daemon shutdown; on POSIX, spawns a process group and kills `-pid` with `SIGKILL`.
 */
export async function runProbeCommand(opts: RunProbeCommandOptions): Promise<RunProbeCommandResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_PROBE_MAX_BYTES;
  const abortSignal = opts.signal ?? probeAbortContext.getStore();

  if (abortSignal?.aborted === true) {
    return {
      ok: false,
      stdout: '',
      stderr: '',
      code: 'ABORTED',
      error: 'Probe aborted (scan superseded by a stricter-budget caller).',
    };
  }

  return new Promise<RunProbeCommandResult>((resolve) => {
    let target: { readonly command: string; readonly args: readonly string[] };
    try {
      target = resolveSpawnTarget(opts.binary, opts.args, opts.env);
    } catch (err) {
      resolve({
        ok: false,
        stdout: '',
        stderr: '',
        code: errnoCodeOf(err) ?? 'SPAWN_FAILED',
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const isUnwrappedCmdShim =
      process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(target.command);
    const spawnCmd = isUnwrappedCmdShim ? 'cmd.exe' : target.command;
    const spawnArgs = isUnwrappedCmdShim
      ? ['/d', '/c', target.command, ...target.args]
      : [...target.args];

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        ok: false,
        stdout: '',
        stderr: '',
        code: errnoCodeOf(err) ?? 'SPAWN_FAILED',
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let resolveChildClosed!: () => void;
    const childClosedPromise = new Promise<void>((res) => {
      resolveChildClosed = res;
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let killed = false;
    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killSettleTimer: ReturnType<typeof setTimeout> | undefined;
    let killPromise: Promise<void> | null = null;
    let onAbort: (() => void) | undefined;
    let unregisterProbe: (() => void) | undefined;

    const finish = (result: RunProbeCommandResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (killSettleTimer !== undefined) {
        clearTimeout(killSettleTimer);
      }
      if (onAbort !== undefined) {
        abortSignal?.removeEventListener('abort', onAbort);
      }
      resolve(result);
    };

    const killTree = (): Promise<void> => {
      if (killPromise !== null) {
        return killPromise;
      }
      killed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onAbort !== undefined) {
        abortSignal?.removeEventListener('abort', onAbort);
      }
      killPromise = (async () => {
        const pid = child.pid;
        if (pid !== undefined) {
          if (process.platform === 'win32') {
            await stopWin32ProcessTree(pid, 0, childClosedPromise);
          } else {
            const currentPgid = readCurrentProcessPgid();
            const trackedDescendants = new Map<
              number,
              { readonly startTicks: string; readonly pgrp: number }
            >();
            if (process.platform === 'linux' && pid > 1) {
              for (const descPid of listProcDescendants(pid)) {
                if (descPid <= 1 || descPid === process.pid || trackedDescendants.has(descPid)) {
                  continue;
                }
                const stat = readProcStat(descPid);
                if (
                  stat !== null &&
                  stat.state !== 'Z' &&
                  stat.state !== 'X' &&
                  stat.state !== 'x'
                ) {
                  trackedDescendants.set(descPid, { startTicks: stat.startTicks, pgrp: stat.pgrp });
                }
              }
            }

            // Kill detached descendants first (snapshot taken before leader exits and reparents them).
            for (const [descPid, entry] of trackedDescendants) {
              if (
                entry.pgrp === descPid &&
                entry.pgrp > 1 &&
                entry.pgrp !== currentPgid &&
                entry.pgrp !== pid
              ) {
                try {
                  process.kill(-entry.pgrp, 'SIGKILL');
                } catch {
                  // Ignore ESRCH / EPERM.
                }
              }
              try {
                process.kill(descPid, 'SIGKILL');
              } catch {
                // Ignore ESRCH / EPERM.
              }
            }

            let pgidKilled = false;
            try {
              process.kill(-pid, 'SIGKILL');
              pgidKilled = true;
            } catch {
              // Process group may already have exited or not be a group leader.
            }
            if (!pgidKilled) {
              try {
                child.kill('SIGKILL');
              } catch {
                // Process already exited.
              }
            }

            const posixDeadline = Date.now() + 500;
            let posixTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                childClosedPromise,
                new Promise<void>((res) => {
                  posixTimer = setTimeout(res, Math.max(0, posixDeadline - Date.now()));
                  posixTimer.unref?.();
                }),
              ]);
            } finally {
              if (posixTimer !== undefined) {
                clearTimeout(posixTimer);
              }
            }

            if (process.platform === 'linux' && trackedDescendants.size > 0) {
              while (trackedDescendants.size > 0 && Date.now() < posixDeadline) {
                for (const [descPid, entry] of trackedDescendants) {
                  const stat = readProcStat(descPid);
                  if (
                    stat === null ||
                    stat.startTicks !== entry.startTicks ||
                    stat.state === 'Z' ||
                    stat.state === 'X' ||
                    stat.state === 'x'
                  ) {
                    trackedDescendants.delete(descPid);
                  }
                }
                if (trackedDescendants.size === 0) {
                  break;
                }
                await new Promise<void>((res) => {
                  const t = setTimeout(res, Math.min(Math.max(1, posixDeadline - Date.now()), 10));
                  t.unref?.();
                });
              }
            }
          }
        }
      })();
      if (abortSignal !== undefined) {
        trackSignalTeardown(abortSignal, killPromise);
      }
      // Guarantee settlement even if an OS pipe lingers after killTree.
      killSettleTimer = setTimeout(() => {
        resolveChildClosed();
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (aborted || abortSignal?.aborted === true) {
          finish({
            ok: false,
            stdout,
            stderr,
            code: 'ABORTED',
            error: 'Probe aborted (scan superseded by a stricter-budget caller).',
          });
          return;
        }
        finish({
          ok: false,
          stdout,
          stderr,
          code: 'TIMEOUT',
          error: `Probe timed out after ${timeoutMs}ms.`,
        });
      }, PROBE_KILL_SETTLE_GRACE_MS);
      killSettleTimer.unref?.();
      return killPromise;
    };

    onAbort = (): void => {
      aborted = true;
      void killTree();
    };

    if (abortSignal !== undefined) {
      unregisterProbe = registerSignalProbe(abortSignal, {
        teardown: () => {
          aborted = true;
          return killTree();
        },
      });
      if (abortSignal.aborted) {
        aborted = true;
        void killTree();
      } else {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    if (!killed && !settled && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void killTree();
      }, timeoutMs);
      timer.unref?.();
    }

    const appendChunk = (targetChunks: Buffer[], chunk: Buffer): void => {
      if (totalBytes >= maxBytes) {
        return;
      }
      const remaining = maxBytes - totalBytes;
      if (chunk.byteLength <= remaining) {
        targetChunks.push(chunk);
        totalBytes += chunk.byteLength;
      } else {
        targetChunks.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => appendChunk(stdoutChunks, chunk));
    child.stderr?.on('data', (chunk: Buffer) => appendChunk(stderrChunks, chunk));

    child.once('error', (err) => {
      unregisterProbe?.();
      resolveChildClosed();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (aborted || abortSignal?.aborted === true) {
        finish({
          ok: false,
          stdout,
          stderr,
          code: 'ABORTED',
          error: 'Probe aborted (scan superseded by a stricter-budget caller).',
        });
        return;
      }
      finish({
        ok: false,
        stdout,
        stderr,
        code: errnoCodeOf(err) ?? 'SPAWN_FAILED',
        error: err.message,
      });
    });

    child.once('close', (exitCode, sig) => {
      unregisterProbe?.();
      resolveChildClosed();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (aborted || abortSignal?.aborted === true) {
        finish({
          ok: false,
          stdout,
          stderr,
          code: 'ABORTED',
          error: 'Probe aborted (scan superseded by a stricter-budget caller).',
        });
        return;
      }
      if (timedOut) {
        finish({
          ok: false,
          stdout,
          stderr,
          code: 'TIMEOUT',
          error: `Probe timed out after ${timeoutMs}ms.`,
        });
        return;
      }
      if (typeof sig === 'string' && sig.length > 0) {
        finish({
          ok: false,
          stdout,
          stderr,
          code: `SIGNAL_${sig}`,
          error: `Probe terminated by ${sig}.`,
        });
        return;
      }
      if (exitCode !== 0) {
        const exitNum = typeof exitCode === 'number' ? exitCode : -1;
        const tail = stderr.trim() || stdout.trim();
        finish({
          ok: false,
          stdout,
          stderr,
          code: `EXIT_${exitNum}`,
          error: tail.length > 0 ? `Command failed with exit code ${exitNum}: ${tail}` : `Command failed with exit code ${exitNum}.`,
        });
        return;
      }
      finish({ ok: true, stdout, stderr, code: 'OK' });
    });
  });
}

/**
 * Runs `<binary> --version` (or `args`) via `runProbeCommand` — NO shell — with a bounded timeout,
 * abort cancellation, and the exact env passed by the caller (the driver supplies the sandbox
 * env; this helper never reads `process.env` on its own). Used for `probe()` ONLY, never for
 * turns (turns MUST go through `ProcessSupervisor.spawnManaged`).
 *
 * - ENOENT → `{ ok: false, code: 'ENOENT' }` (CLI not installed).
 * - EACCES / spawn errors → `code` = errno string.
 * - Non-zero exit / signal / timeout → `code` = `'EXIT_<n>'` / `'SIGNAL_<sig>'` / `'TIMEOUT'`.
 * - Empty stdout → `code` = `'EMPTY_OUTPUT'`.
 */
export async function probeCliVersion(opts: ProbeCliVersionOptions): Promise<ProbeCliVersionResult> {
  const res = await runProbeCommand({
    binary: opts.binary,
    args: opts.args ?? ['--version'],
    env: opts.env,
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    signal: opts.signal,
  });
  if (!res.ok) {
    return {
      ok: false,
      version: null,
      error: res.error ?? `Probe failed (${res.code}).`,
      code: res.code,
    };
  }
  const version = res.stdout.trim();
  if (version.length === 0) {
    return {
      ok: false,
      version: null,
      error: 'CLI printed an empty version string.',
      code: 'EMPTY_OUTPUT',
    };
  }
  return { ok: true, version };
}
