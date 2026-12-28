import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  type CanonicalAgentEvent,
  CanonicalAgentEventSchema,
  type EvaluateHighRiskDiffInput,
  type HighRiskDiffFuseReport,
  type SubtaskLogEntry,
  type SubtaskRun,
} from '@agent-delegate/contracts';
import {
  assertPathContained,
  getErrnoCode,
  resolveRunLogPaths,
  type StatePaths,
} from '../../config/index.js';
import { evaluateHighRiskDiffFuse } from '../../domain/plans/high-risk-diff-fuse.js';
import type { ProcessRunsRepositoryPort as ProcessRunsRepository } from '../../ports/repositories.js';
import type { stopWin32ProcessTree } from '../../config/process-tree-stopper.js';
import type { VerifyCommandRunnerPort, WorktreeStatePathsPort } from '../../ports/worktree.js';

const MAX_VERIFY_CAPTURE_BYTES = 64 * 1024;
const VERIFY_OUTPUT_TAIL_CHARS = 8192;

const SENSITIVE_VERIFY_ENV_KEYS = new Set<string>(['DAEMON_TOKEN', 'SESSION_MCP_TOKEN']);

function buildVerifyScrubbedEnv(): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      typeof value !== 'string' ||
      key.length === 0 ||
      key.includes('=') ||
      key.includes('\0') ||
      value.includes('\0')
    ) {
      continue;
    }
    const upper = key.toUpperCase();
    if (upper.startsWith('AGENT_DELEGATE_') || SENSITIVE_VERIFY_ENV_KEYS.has(upper)) {
      continue;
    }
    cleanEnv[key] = value;
  }
  cleanEnv['GIT_TERMINAL_PROMPT'] = '0';
  return cleanEnv;
}

function appendBoundedBuffer(chunks: Buffer[], totalRef: { bytes: number }, chunk: Buffer): void {
  chunks.push(chunk);
  totalRef.bytes += chunk.byteLength;
  while (chunks.length > 1 && totalRef.bytes - chunks[0]!.byteLength >= MAX_VERIFY_CAPTURE_BYTES) {
    const removed = chunks.shift()!;
    totalRef.bytes -= removed.byteLength;
  }
}

function formatVerifyTail(chunks: readonly Buffer[]): string {
  const full = Buffer.concat(chunks).toString('utf8').trim();
  if (full.length <= VERIFY_OUTPUT_TAIL_CHARS) {
    return full;
  }
  return full.slice(-VERIFY_OUTPUT_TAIL_CHARS);
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

async function runVerifyCommandProcess(input: {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly stopWin32ProcessTreeFn: typeof stopWin32ProcessTree;
  readonly signal?: AbortSignal;
  readonly preVerifyFuse?: {
    readonly worktreeManager: {
      getWorkingTreeHighRiskInput: (a: {
        cwd: string;
        baseCommit: string;
        planId?: string;
        subtaskId?: string;
      }) => Promise<EvaluateHighRiskDiffInput>;
    };
    readonly baseCommit?: string;
    readonly planId?: string;
    readonly subtaskId?: string;
  };
}): Promise<{
  readonly exitCode: number;
  readonly outputTail: string;
  readonly fuseReport?: HighRiskDiffFuseReport;
}> {
  const fuse = input.preVerifyFuse;
  if (fuse && fs.existsSync(path.join(input.cwd, '.git'))) {
    const req = {
      cwd: input.cwd,
      baseCommit: fuse.baseCommit ?? 'HEAD',
      ...(fuse.planId ? { planId: fuse.planId } : {}),
      ...(fuse.subtaskId ? { subtaskId: fuse.subtaskId } : {}),
    };
    const fuseReport = evaluateHighRiskDiffFuse(
      await fuse.worktreeManager.getWorkingTreeHighRiskInput(req),
    );
    if (fuseReport.triggered) {
      const hits = fuseReport.hits.map((h) => `${h.category}:${h.filePath}`).join(', ');
      return {
        exitCode: -2,
        outputTail: `[HIGH_RISK_DIFF_FUSE] Blocked verifyCommand before execution (${hits}).`,
        fuseReport,
      };
    }
  }

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const totalBytes = { bytes: 0 };

  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(input.command, {
        cwd: input.cwd,
        env: buildVerifyScrubbedEnv(),
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      resolve({ exitCode: 1, outputTail: msg });
      return;
    }

    let resolveChildClosed!: () => void;
    const childClosedPromise = new Promise<void>((res) => {
      resolveChildClosed = res;
    });

    let settled = false;
    let killed = false;
    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const killChild = (): void => {
      if (killed) {
        return;
      }
      killed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onAbort !== undefined) {
        input.signal?.removeEventListener('abort', onAbort);
      }
      if (child.pid === undefined) {
        return;
      }
      if (process.platform === 'win32') {
        void input.stopWin32ProcessTreeFn(child.pid, 0, childClosedPromise);
        return;
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
        return;
      } catch {
        // Process group may already have exited; fall back to direct child kill.
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
    };

    const finish = (exitCode: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onAbort !== undefined) {
        input.signal?.removeEventListener('abort', onAbort);
      }
      const tail = formatVerifyTail([...stdoutChunks, ...stderrChunks]);
      resolve({ exitCode, outputTail: tail });
    };

    onAbort = (): void => {
      aborted = true;
      killChild();
    };

    if (input.signal !== undefined) {
      if (input.signal.aborted) {
        aborted = true;
        killChild();
      } else {
        input.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    if (!killed && !settled) {
      timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, input.timeoutMs);
      timer.unref?.();
    }

    child.stdout?.on('data', (chunk: Buffer) =>
      appendBoundedBuffer(stdoutChunks, totalBytes, chunk),
    );
    child.stderr?.on('data', (chunk: Buffer) =>
      appendBoundedBuffer(stderrChunks, totalBytes, chunk),
    );

    child.on('error', (err) => {
      resolveChildClosed();
      appendBoundedBuffer(stderrChunks, totalBytes, Buffer.from(err.message, 'utf8'));
      finish(1);
    });

    child.on('close', (code) => {
      resolveChildClosed();
      if (aborted || timedOut) {
        finish(code !== null && code !== 0 ? code : -1);
        return;
      }
      finish(code ?? 1);
    });
  });
}

function readLogLinesSafe(logsDir: string, filePath: string): string[] {
  let realLogsDir: string;
  try {
    realLogsDir = fs.realpathSync(logsDir);
  } catch {
    return [];
  }
  if (!isRegularNonSymlinkFile(filePath)) {
    return [];
  }
  let realFile: string;
  try {
    realFile = fs.realpathSync(filePath);
    assertPathContained(realLogsDir, realFile);
  } catch {
    return [];
  }
  try {
    const raw = fs.readFileSync(realFile, 'utf8');
    return raw.split(/\r?\n/).filter((line) => line.length > 0);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return [];
    }
    return [];
  }
}

function readSubtaskRunLogEntriesFromDisk(input: {
  readonly statePaths: WorktreeStatePathsPort;
  readonly processRunsRepo: ProcessRunsRepository | undefined;
  readonly run: SubtaskRun;
  readonly tailLines: number;
}): SubtaskLogEntry[] {
  const entries: Array<Omit<SubtaskLogEntry, 'seq'>> = [];
  const fallbackTs = input.run.finishedAt ?? input.run.startedAt;

  if (input.run.processRunId !== null) {
    const processRun = input.processRunsRepo?.findById(input.run.processRunId) ?? null;
    const defaultPaths = resolveRunLogPaths(input.statePaths as StatePaths, input.run.processRunId);
    const agentJsonlPath = processRun?.logPath ?? defaultPaths.agentJsonlPath;
    const stderrLogPath = processRun?.stderrPath ?? defaultPaths.stderrLogPath;

    for (const line of readLogLinesSafe(input.statePaths.logsDir, agentJsonlPath)) {
      let parsedEvent: CanonicalAgentEvent | undefined;
      try {
        const rawJson: unknown = JSON.parse(line);
        const check = CanonicalAgentEventSchema.safeParse(rawJson);
        if (check.success) {
          parsedEvent = check.data;
        }
      } catch {
        // Non-JSON stdout line; fall back to stdout entry.
      }
      if (parsedEvent !== undefined) {
        entries.push({
          ts: parsedEvent.timestamp,
          stream: 'canonical',
          text: line,
          event: parsedEvent,
        });
      } else {
        entries.push({
          ts: fallbackTs,
          stream: 'stdout',
          text: line,
        });
      }
    }

    for (const line of readLogLinesSafe(input.statePaths.logsDir, stderrLogPath)) {
      entries.push({
        ts: fallbackTs,
        stream: 'stderr',
        text: line,
      });
    }
  }

  if (input.run.verifyOutputTail !== null && input.run.verifyOutputTail.length > 0) {
    for (const line of input.run.verifyOutputTail.split(/\r?\n/)) {
      if (line.length > 0) {
        entries.push({
          ts: fallbackTs,
          stream: 'verify',
          text: line,
        });
      }
    }
  }

  const sliced = input.tailLines > 0 ? entries.slice(-input.tailLines) : [];
  return sliced.map((entry, idx) => ({
    seq: idx + 1,
    ts: entry.ts,
    stream: entry.stream,
    text: entry.text,
    ...(entry.event !== undefined ? { event: entry.event } : {}),
  }));
}

export const defaultVerifyCommandRunner: VerifyCommandRunnerPort = {
  runVerifyCommandProcess: (input) =>
    runVerifyCommandProcess({
      command: input.command,
      cwd: input.cwd,
      timeoutMs: input.timeoutMs,
      stopWin32ProcessTreeFn: (input.stopWin32ProcessTreeFn ??
        (async () => undefined)) as typeof stopWin32ProcessTree,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.preVerifyFuse !== undefined ? { preVerifyFuse: input.preVerifyFuse } : {}),
    }),
  readSubtaskRunLogEntriesFromDisk,
};
