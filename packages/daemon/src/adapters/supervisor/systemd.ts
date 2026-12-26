import { execFile } from 'node:child_process';
import { assertFiniteNumber } from '../../config/proc-identity.js';

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const ACTIVE_SYSTEMD_STATES: ReadonlySet<string> = new Set([
  'active',
  'activating',
  'reloading',
  'deactivating',
]);

export interface BuildSystemdRunArgsInput {
  unitName: string;
  cwd: string;
  command: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  graceMs: number;
  unsetEnv?: readonly string[];
}

export interface SystemdUnitState {
  readonly activeState: string;
  readonly subState: string;
  readonly mainPid: number | null;
  readonly isActive: boolean;
}

export interface SystemdExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export type SystemdExecFn = (
  file: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<SystemdExecResult>;

export interface SystemdExecDeps {
  execFn?: SystemdExecFn;
  env?: NodeJS.ProcessEnv;
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
  sleepFn?: (ms: number) => Promise<void>;
}

function defaultSystemdExec(
  file: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<SystemdExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        env: options?.env ?? process.env,
        timeout: options?.timeoutMs ?? 5000,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          const code =
            typeof (error as { code?: unknown }).code === 'number'
              ? ((error as { code: number }).code)
              : null;
          resolve({
            exitCode: code,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            error,
          });
          return;
        }
        resolve({
          exitCode: 0,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
        });
      },
    );
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Sanitizes a `runId` into a valid systemd transient service unit name
 * (`agent-delegate-<sanitized>.service`), replacing characters outside `[A-Za-z0-9._:-]`
 * with `_` and capping the sanitized suffix to 180 characters.
 */
export function buildSystemdUnitName(runId: string): string {
  const sanitized = runId.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 180);
  const safeSuffix = sanitized.length > 0 ? sanitized : 'run';
  return `agent-delegate-${safeSuffix}.service`;
}

/**
 * Builds the exact `systemd-run` argv array for Tier 1 cgroup process-tree supervision.
 */
export function buildSystemdRunArgs(input: BuildSystemdRunArgsInput): string[] {
  const validGraceMs = assertFiniteNumber(input.graceMs, 'graceMs');
  const timeoutSec = Math.max(1, Math.ceil(Math.max(0, validGraceMs) / 1000));
  const args: string[] = [
    '--user',
    '--quiet',
    '--collect',
    '--pipe',
    '--service-type=exec',
    '--property=KillMode=control-group',
    `--property=TimeoutStopSec=${timeoutSec}s`,
    `--unit=${input.unitName}`,
    `--working-directory=${input.cwd}`,
  ];

  const hasExplicitToken =
    input.env !== undefined && input.env['AGENT_DELEGATE_DAEMON_TOKEN'] !== undefined;

  if (input.env !== undefined) {
    for (const [key, value] of Object.entries(input.env)) {
      if (value === undefined) {
        continue;
      }
      if (!ENV_KEY_REGEX.test(key) || value.includes('\0')) {
        continue;
      }
      args.push(`--setenv=${key}=${value}`);
    }
  }

  const unsetList = new Set<string>(input.unsetEnv ?? []);
  if (!hasExplicitToken) {
    unsetList.add('AGENT_DELEGATE_DAEMON_TOKEN');
  }
  for (const key of unsetList) {
    if (ENV_KEY_REGEX.test(key)) {
      args.push(`--property=UnsetEnvironment=${key}`);
    }
  }

  args.push('--', input.command, ...(input.args ?? []));
  return args;
}

export async function inspectSystemdUnit(
  unitName: string,
  deps: SystemdExecDeps = {},
): Promise<SystemdUnitState | null> {
  const execFn = deps.execFn ?? defaultSystemdExec;
  const res = await execFn(
    'systemctl',
    ['--user', 'show', '--property=ActiveState,SubState,MainPID', '--value', unitName],
    { env: deps.env, timeoutMs: 3000 },
  );
  if (res.exitCode !== 0 && res.stdout.trim().length === 0) {
    return null;
  }
  const lines = res.stdout.split(/\r?\n/).map((line) => line.trim());
  const activeState = (lines[0] ?? 'inactive').toLowerCase();
  const subState = (lines[1] ?? '').toLowerCase();
  const mainPidRaw = lines[2] ?? '';
  let mainPid: number | null = null;
  if (/^\d+$/.test(mainPidRaw)) {
    const parsed = Number(mainPidRaw);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      mainPid = parsed;
    }
  }

  return {
    activeState,
    subState,
    mainPid,
    isActive: ACTIVE_SYSTEMD_STATES.has(activeState),
  };
}

/**
 * Stops a systemd user transient unit gracefully via `systemctl --user stop <unit>`, waits up to
 * `graceMs`, and escalates to `systemctl --user kill --kill-who=all --signal=SIGKILL <unit>`
 * (plus fallback `SIGKILL` to `childPid` if provided).
 */
export async function stopSystemdUnit(
  unitName: string,
  graceMs: number,
  options?: {
    childPid?: number | null;
    waitForExit?: Promise<unknown>;
    deps?: SystemdExecDeps;
  },
): Promise<{ escalatedToKill: boolean }> {
  const deps = options?.deps ?? {};
  const execFn = deps.execFn ?? defaultSystemdExec;
  const killFn = deps.killFn ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const sleepFn = deps.sleepFn ?? defaultSleep;
  const safeGraceMs = Math.max(0, Math.floor(assertFiniteNumber(graceMs, 'graceMs')));

  // Kick off graceful stop without blocking our grace timer indefinitely.
  const stopCmdPromise = execFn('systemctl', ['--user', 'stop', unitName], {
    env: deps.env,
    timeoutMs: Math.max(safeGraceMs + 2000, 5000),
  }).catch(() => undefined);

  let exitedBeforeGrace = false;
  if (options?.waitForExit !== undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const winner = await Promise.race([
        options.waitForExit.then(() => 'exited' as const),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), safeGraceMs);
        }),
      ]);
      exitedBeforeGrace = winner === 'exited';
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  } else {
    const deadline = Date.now() + safeGraceMs;
    for (;;) {
      const state = await inspectSystemdUnit(unitName, deps);
      if (state === null || !state.isActive) {
        exitedBeforeGrace = true;
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }
      await sleepFn(Math.min(remaining, 50));
    }
  }

  if (exitedBeforeGrace) {
    await stopCmdPromise;
    return { escalatedToKill: false };
  }

  // Escalate to SIGKILL across the entire control group.
  await execFn(
    'systemctl',
    ['--user', 'kill', '--kill-who=all', '--signal=SIGKILL', unitName],
    { env: deps.env, timeoutMs: 3000 },
  );

  if (options?.childPid !== undefined && options.childPid !== null && options.childPid > 1) {
    try {
      killFn(options.childPid, 'SIGKILL');
    } catch {
      // Ignore ESRCH/EPERM on fallback kill.
    }
  }

  await stopCmdPromise;
  return { escalatedToKill: true };
}
