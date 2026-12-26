import type { ProcessBackend, RawLogPointer } from '@agent-delegate/contracts';
import type { TerminalProcessRunStatusPort } from './repositories-core.js';

export const RAW_LOG_POINTER_HEADER_MAX_BYTES = 256;

export type LineTerminatorKind = 'lf' | 'crlf' | 'eof';

export interface StdoutLineFrame extends RawLogPointer {
  readonly line: string;
  readonly terminatedBy: LineTerminatorKind;
}

export interface OversizedLineInfo extends RawLogPointer {
  readonly maxLineBytes: number;
  readonly terminatedBy: LineTerminatorKind;
}

export interface ManagedSpawnSpec {
  runId?: string;
  command: string;
  args?: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
  naturalExitGraceMs?: number;
  timeoutMs?: number;
  maxLineBytes?: number;
  backend?: ProcessBackend;
  onStdoutLine?: (frame: StdoutLineFrame) => void | Promise<void>;
  onOversizedStdoutLine?: (info: OversizedLineInfo) => void | Promise<void>;
  onStderrChunk?: (chunk: Buffer) => void | Promise<void>;
}

export interface ManagedExitResult {
  readonly runId: string;
  readonly backend: ProcessBackend;
  readonly status: TerminalProcessRunStatusPort;
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly systemdUnit: string | null;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stopRequested: boolean;
  readonly logPath: string;
  readonly stderrPath: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly lineCount: number;
  readonly oversizedLineCount: number;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface ManagedProcessHandle {
  readonly runId: string;
  readonly backend: ProcessBackend;
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly systemdUnit: string | null;
  readonly logPath: string;
  readonly stderrPath: string;
  rotateLogs?(nextRunId: string): { readonly logPath: string; readonly stderrPath: string };
  writeStdin(chunk: string | Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  stop(graceMs?: number): Promise<void>;
  wait(): Promise<ManagedExitResult>;
}

export interface ProcessSupervisorPort {
  readonly activeCount: number;
  detectBackend(): ProcessBackend;
  shutdownAll(graceMs?: number): Promise<void>;
  spawnManaged(spec: ManagedSpawnSpec): Promise<ManagedProcessHandle>;
}
