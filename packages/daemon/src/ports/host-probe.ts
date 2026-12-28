import type { DoctorReport, DriversModelsResponse, QuotaSnapshot } from '@agent-delegate/contracts';
import type { ProcessSupervisorPort } from './process-supervisor.js';

export type QuotaProcessSupervisorPort = Pick<ProcessSupervisorPort, 'spawnManaged'>;

export interface FetchQuotaPortOptions {
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly binaryPath?: string;
  readonly userHomeDir?: string;
  readonly cwd?: string;
  readonly supervisor?: QuotaProcessSupervisorPort;
  readonly signal?: AbortSignal;
}

export interface CodexQuotaClientPort {
  fetchQuota(opts?: FetchQuotaPortOptions): Promise<QuotaSnapshot | null>;
}

export interface DoctorReportSourcePort {
  getCachedReport(): DoctorReport | null;
  getDisposalSignal?(): AbortSignal;
}

export interface GetModelsPortOptions {
  readonly refresh?: boolean;
  readonly workspacePath?: string | null;
  readonly preferCached?: boolean;
}

export interface ModelProbeServicePort {
  getModels(opts?: GetModelsPortOptions): Promise<DriversModelsResponse>;
  getCachedModels(workspacePath?: string | null): DriversModelsResponse | null;
  clearCache(): void;
  dispose(): Promise<void>;
}

export interface RunProbeCommandPortOptions {
  readonly binary: string;
  readonly args?: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface RunProbeCommandPortResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: string;
  readonly error?: string;
}

export interface CommandProbeRunnerPort {
  runProbeCommand(opts: RunProbeCommandPortOptions): Promise<RunProbeCommandPortResult>;
  withProbeAbortSignal<T>(signal: AbortSignal, fn: () => T): T;
  awaitAbortedProbes(signal: AbortSignal, timeoutMs?: number): Promise<void>;
}

export interface AntigravityCompanionHandoffInput {
  readonly cwd: string;
  readonly channelTitle: string;
  readonly roleDisplayName: string;
  readonly prompt: string;
  readonly userHomeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly launchProcess?: (cmd: string, args: readonly string[], cwd: string) => Promise<void>;
}

export interface AntigravityCompanionHandoffResult {
  readonly handedOff: boolean;
  readonly binaryPath: string | null;
  readonly method: 'agentapi' | 'ide_window' | 'unavailable';
  readonly briefMarkdown: string;
  readonly reason: string;
}

export type AntigravityCompanionHandoffPort = (
  input: AntigravityCompanionHandoffInput,
) => Promise<AntigravityCompanionHandoffResult>;

export const unavailableAntigravityCompanionHandoff: AntigravityCompanionHandoffPort =
  async () => ({
    handedOff: false,
    binaryPath: null,
    method: 'unavailable',
    briefMarkdown: '',
    reason: 'Antigravity companion handoff adapter is not configured.',
  });

export type StopWin32ProcessTreePort = (
  pid: number,
  graceMs: number,
  childClosed: Promise<unknown>,
) => Promise<unknown>;
