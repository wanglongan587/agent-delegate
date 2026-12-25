import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import {
  type ProcessBackend,
  type SupervisorBackendConfig,
  SupervisorBackendConfigSchema,
} from '@agent-delegate/contracts';
import { resolveSubreaperWrapperPath } from './subreaper.js';

export const ENV_SUPERVISOR_BACKEND = 'AGENT_DELEGATE_SUPERVISOR_BACKEND';

export type SupervisorConfigErrorCode =
  | 'INVALID_SUPERVISOR_BACKEND'
  | 'SUPERVISOR_BACKEND_UNAVAILABLE'
  | 'UNSUPPORTED_PLATFORM';

export class SupervisorConfigError extends Error {
  readonly code: SupervisorConfigErrorCode;
  readonly configuredBackend?: string;

  constructor(
    code: SupervisorConfigErrorCode,
    message: string,
    options?: { configuredBackend?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SupervisorConfigError';
    this.code = code;
    if (options?.configuredBackend !== undefined) {
      this.configuredBackend = options.configuredBackend;
    }
  }
}

export interface BackendProbeResult {
  readonly available: boolean;
  readonly reason: string;
}

export interface BackendDetectionReport {
  readonly configured: SupervisorBackendConfig;
  readonly selected: ProcessBackend;
  readonly probes: {
    readonly systemd: BackendProbeResult;
    readonly subreaper: BackendProbeResult;
    readonly process_group: BackendProbeResult;
  };
}

export interface ExecProbeResult {
  readonly status: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: Error;
}

export type ExecProbeFn = (
  file: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number },
) => ExecProbeResult;

export interface BackendProbeDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pythonBin?: string;
  subreaperScriptPath?: string;
  execProbeFn?: ExecProbeFn;
  fileExistsFn?: (filePath: string) => boolean;
}

export interface DetectBackendOptions {
  backend?: string;
  env?: NodeJS.ProcessEnv;
  deps?: BackendProbeDeps;
}

const PYTHON_SUBREAPER_PROBE_SCRIPT = [
  'import ctypes, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]',
  'libc.prctl.restype = ctypes.c_int',
  'rc = libc.prctl(36, 1, 0, 0, 0)',
  'sys.exit(0 if rc == 0 else 1)',
].join('; ');

function defaultExecProbe(
  file: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number },
): ExecProbeResult {
  const res = spawnSync(file, [...args], {
    env: options.env ?? process.env,
    timeout: options.timeout ?? 2500,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    error: res.error,
  };
}

export function probeSystemd(deps: BackendProbeDeps = {}): BackendProbeResult {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') {
    return { available: false, reason: `systemd user bus is Linux-only (platform=${platform}).` };
  }

  const execFn = deps.execProbeFn ?? defaultExecProbe;
  const env = deps.env ?? process.env;

  const runProbe = execFn('systemd-run', ['--version'], { env, timeout: 2500 });
  if (runProbe.error || runProbe.status !== 0) {
    return {
      available: false,
      reason: `systemd-run unavailable: ${runProbe.error?.message ?? (runProbe.stderr?.trim() || `exit ${String(runProbe.status)}`)}`,
    };
  }

  const busProbe = execFn('systemctl', ['--user', 'show-environment'], { env, timeout: 2500 });
  if (busProbe.error || busProbe.status !== 0) {
    return {
      available: false,
      reason: `systemd user bus unavailable: ${busProbe.error?.message ?? (busProbe.stderr?.trim() || `exit ${String(busProbe.status)}`)}`,
    };
  }

  return { available: true, reason: 'systemd-run --user and user D-Bus session available.' };
}

export function probeSubreaper(deps: BackendProbeDeps = {}): BackendProbeResult {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') {
    return {
      available: false,
      reason: `PR_SET_CHILD_SUBREAPER is Linux-only (platform=${platform}).`,
    };
  }

  const scriptPath = deps.subreaperScriptPath ?? resolveSubreaperWrapperPath();
  const existsFn = deps.fileExistsFn ?? fs.existsSync;
  if (!existsFn(scriptPath)) {
    return {
      available: false,
      reason: `subreaper wrapper script not found at ${scriptPath}.`,
    };
  }

  const pythonBin = deps.pythonBin ?? 'python3';
  const execFn = deps.execProbeFn ?? defaultExecProbe;
  const env = deps.env ?? process.env;

  const probe = execFn(pythonBin, ['-c', PYTHON_SUBREAPER_PROBE_SCRIPT], {
    env,
    timeout: 2000,
  });
  if (probe.error || probe.status !== 0) {
    return {
      available: false,
      reason: `python3 prctl(PR_SET_CHILD_SUBREAPER) probe failed: ${probe.error?.message ?? (probe.stderr?.trim() || `exit ${String(probe.status)}`)}`,
    };
  }

  return {
    available: true,
    reason: `python3 PR_SET_CHILD_SUBREAPER and ${scriptPath} available.`,
  };
}

export function probeProcessGroup(deps: BackendProbeDeps = {}): BackendProbeResult {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') {
    return {
      available: true,
      reason: 'Windows native process tree supervision (taskkill /T /F) available on win32.',
    };
  }
  return { available: true, reason: `POSIX detached process group available on ${platform}.` };
}

function resolveConfiguredBackend(options: DetectBackendOptions): {
  configured: SupervisorBackendConfig;
  mergedDeps: BackendProbeDeps;
} {
  const env = options.env ?? options.deps?.env ?? process.env;
  const rawConfigured = options.backend ?? env[ENV_SUPERVISOR_BACKEND];
  const normalizedConfigured =
    rawConfigured === undefined || rawConfigured.trim().length === 0
      ? 'auto'
      : rawConfigured.trim();

  const parsedConfig = SupervisorBackendConfigSchema.safeParse(normalizedConfigured);
  if (!parsedConfig.success) {
    throw new SupervisorConfigError(
      'INVALID_SUPERVISOR_BACKEND',
      `Invalid ${ENV_SUPERVISOR_BACKEND}="${normalizedConfigured}". Expected one of: auto, systemd, subreaper, process_group.`,
      { configuredBackend: normalizedConfigured },
    );
  }

  return {
    configured: parsedConfig.data,
    mergedDeps: {
      ...options.deps,
      env,
    },
  };
}

/**
 * Pure, uncached backend detection obeying `AGENT_DELEGATE_SUPERVISOR_BACKEND`
 * (`auto | systemd | subreaper | process_group`). Executes all three tier probes for full diagnostics.
 * Throws `SupervisorConfigError` on invalid values, unavailable explicit overrides, or unsupported platforms (`win32`).
 */
export function detectBackendDetailed(options: DetectBackendOptions = {}): BackendDetectionReport {
  const { configured, mergedDeps } = resolveConfiguredBackend(options);

  const systemdProbe = probeSystemd(mergedDeps);
  const subreaperProbe = probeSubreaper(mergedDeps);
  const pgProbe = probeProcessGroup(mergedDeps);

  const probes = {
    systemd: systemdProbe,
    subreaper: subreaperProbe,
    process_group: pgProbe,
  };

  if (configured === 'systemd') {
    if (!systemdProbe.available) {
      throw new SupervisorConfigError(
        'SUPERVISOR_BACKEND_UNAVAILABLE',
        `Requested supervisor backend "systemd" is unavailable: ${systemdProbe.reason}`,
        { configuredBackend: configured },
      );
    }
    return { configured, selected: 'systemd', probes };
  }

  if (configured === 'subreaper') {
    if (!subreaperProbe.available) {
      throw new SupervisorConfigError(
        'SUPERVISOR_BACKEND_UNAVAILABLE',
        `Requested supervisor backend "subreaper" is unavailable: ${subreaperProbe.reason}`,
        { configuredBackend: configured },
      );
    }
    return { configured, selected: 'subreaper', probes };
  }

  if (configured === 'process_group') {
    if (!pgProbe.available) {
      throw new SupervisorConfigError(
        'UNSUPPORTED_PLATFORM',
        `Requested supervisor backend "process_group" is unavailable: ${pgProbe.reason}`,
        { configuredBackend: configured },
      );
    }
    return { configured, selected: 'process_group', probes };
  }

  // configured === 'auto'
  if (systemdProbe.available) {
    return { configured, selected: 'systemd', probes };
  }
  if (subreaperProbe.available) {
    return { configured, selected: 'subreaper', probes };
  }
  if (pgProbe.available) {
    return { configured, selected: 'process_group', probes };
  }

  throw new SupervisorConfigError(
    'UNSUPPORTED_PLATFORM',
    `No supported process supervisor backend available on platform=${mergedDeps.platform ?? process.platform}.`,
    { configuredBackend: configured },
  );
}

/**
 * Pure, uncached backend detection that short-circuits probes for explicit overrides
 * (skipping unnecessary `systemd`/`python3` `spawnSync` calls when `process_group` is requested)
 * and evaluates `auto` tiers lazily in priority order (`systemd` -> `subreaper` -> `process_group`).
 */
export function detectBackend(options: DetectBackendOptions = {}): ProcessBackend {
  const { configured, mergedDeps } = resolveConfiguredBackend(options);

  if (configured === 'process_group') {
    const pgProbe = probeProcessGroup(mergedDeps);
    if (!pgProbe.available) {
      throw new SupervisorConfigError(
        'UNSUPPORTED_PLATFORM',
        `Requested supervisor backend "process_group" is unavailable: ${pgProbe.reason}`,
        { configuredBackend: configured },
      );
    }
    return 'process_group';
  }

  if (configured === 'systemd') {
    const systemdProbe = probeSystemd(mergedDeps);
    if (!systemdProbe.available) {
      throw new SupervisorConfigError(
        'SUPERVISOR_BACKEND_UNAVAILABLE',
        `Requested supervisor backend "systemd" is unavailable: ${systemdProbe.reason}`,
        { configuredBackend: configured },
      );
    }
    return 'systemd';
  }

  if (configured === 'subreaper') {
    const subreaperProbe = probeSubreaper(mergedDeps);
    if (!subreaperProbe.available) {
      throw new SupervisorConfigError(
        'SUPERVISOR_BACKEND_UNAVAILABLE',
        `Requested supervisor backend "subreaper" is unavailable: ${subreaperProbe.reason}`,
        { configuredBackend: configured },
      );
    }
    return 'subreaper';
  }

  // configured === 'auto'
  if (probeSystemd(mergedDeps).available) {
    return 'systemd';
  }
  if (probeSubreaper(mergedDeps).available) {
    return 'subreaper';
  }
  if (probeProcessGroup(mergedDeps).available) {
    return 'process_group';
  }

  throw new SupervisorConfigError(
    'UNSUPPORTED_PLATFORM',
    `No supported process supervisor backend available on platform=${mergedDeps.platform ?? process.platform}.`,
    { configuredBackend: configured },
  );
}
