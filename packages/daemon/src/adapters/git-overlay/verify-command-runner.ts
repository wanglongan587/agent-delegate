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
import { stopWin32ProcessTree } from '../../config/process-tree-stopper.js';
import type {
  SubtaskRunLogPage,
  VerifyCommandRunnerPort,
  WorktreeStatePathsPort,
} from '../../ports/worktree.js';
import type { WorktreeSlotIsolationPort } from '../../ports/worktree-isolation.js';

const MAX_VERIFY_CAPTURE_BYTES = 64 * 1024;
const VERIFY_OUTPUT_TAIL_CHARS = 2048;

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

function resolveVerifyLogFilePath(input: {
  readonly logFilePath?: string;
  readonly subtaskRunId?: string;
  readonly statePaths?: WorktreeStatePathsPort;
}): string | null {
  const logsDir = input.statePaths ? path.resolve(input.statePaths.logsDir) : null;
  const resolved = input.logFilePath
    ? path.resolve(input.logFilePath)
    : logsDir && input.subtaskRunId
      ? path.resolve(logsDir, `verify-${input.subtaskRunId.replace(/[^A-Za-z0-9_.-]/g, '_')}.log`)
      : null;
  if (resolved && logsDir) assertPathContained(logsDir, resolved);
  return resolved;
}

async function runVerifyCommandProcess(input: {
  readonly onVerifySpawn?: (pid: number) => boolean;
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly logFilePath?: string;
  readonly subtaskRunId?: string;
  readonly statePaths?: WorktreeStatePathsPort;
  readonly workspaceId?: string;
  readonly worktreeSlotIsolation?: WorktreeSlotIsolationPort;
  readonly stopWin32ProcessTreeFn?: (
    pid: number,
    graceMs: number,
    childClosed: Promise<unknown>,
  ) => Promise<unknown>;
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
  readonly logPath?: string | null;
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
        logPath: null,
        fuseReport,
      };
    }
  }
  if (input.signal?.aborted) {
    return { exitCode: -1, outputTail: '', logPath: null };
  }
  const slotIsolation = input.worktreeSlotIsolation;
  const releaseCompileLock = slotIsolation
    ? await slotIsolation.acquireWorkspaceCompileLock(input.workspaceId ?? input.cwd)
    : undefined;
  if (input.signal?.aborted) {
    releaseCompileLock?.();
    return { exitCode: -1, outputTail: '', logPath: null };
  }
  let slotEnv: Readonly<Record<string, string>> | undefined;
  try {
    slotEnv = slotIsolation ? slotIsolation.getWorktreeSlotEnv(input.cwd).env : undefined;
  } catch (err) {
    releaseCompileLock?.();
    throw err;
  }
  const spawnEnv = slotEnv ? { ...buildVerifyScrubbedEnv(), ...slotEnv } : buildVerifyScrubbedEnv();

  let resolvedLogPath: string | null = null;
  let logStream: fs.WriteStream | null = null;
  try {
    resolvedLogPath = resolveVerifyLogFilePath(input);
    if (resolvedLogPath) {
      fs.mkdirSync(path.dirname(resolvedLogPath), { recursive: true });
      logStream = fs.createWriteStream(resolvedLogPath, { flags: 'w', mode: 0o600 });
      logStream.on('error', () => {
        logStream = null;
      });
    }
  } catch {
    resolvedLogPath = null;
    logStream = null;
  }
  const interleavedChunks: Buffer[] = [];
  const totalBytes = { bytes: 0 };
  const closeLogStream = () => {
    const s = logStream;
    logStream = null;
    return !s
      ? Promise.resolve()
      : new Promise<void>((r) => {
          s.once('error', () => r()).end(() => r());
        });
  };

  const childPromise = new Promise<{
    readonly exitCode: number;
    readonly outputTail: string;
    readonly logPath?: string | null;
  }>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(input.command, {
        cwd: input.cwd,
        env: spawnEnv,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void closeLogStream().then(() => {
        resolve({ exitCode: 1, outputTail: msg, logPath: resolvedLogPath });
      });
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
        const stopTree = input.stopWin32ProcessTreeFn ?? stopWin32ProcessTree;
        void stopTree(child.pid, 0, childClosedPromise);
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
      const tail = formatVerifyTail(interleavedChunks);
      void closeLogStream().then(() => {
        resolve({ exitCode, outputTail: tail, logPath: resolvedLogPath });
      });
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

    const recordChunk = (chunk: Buffer): void => {
      appendBoundedBuffer(interleavedChunks, totalBytes, chunk);
      logStream?.write(chunk);
    };

    child.stdout?.on('data', recordChunk);
    child.stderr?.on('data', recordChunk);

    child.on('error', (err) => {
      resolveChildClosed();
      recordChunk(Buffer.from(err.message, 'utf8'));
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
    // Refuse to let a detached verification outlive a lost checkpoint.
    if (child.pid !== undefined && input.onVerifySpawn) {
      try {
        if (input.onVerifySpawn(child.pid)) return;
      } catch {
        // A closed store cannot own a new verification.
      }
      aborted = true;
      killChild();
    }
  });
  try {
    return await childPromise;
  } finally {
    releaseCompileLock?.();
  }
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

function readSubtaskRunLogEntriesFromDisk(
  input: {
    readonly statePaths: WorktreeStatePathsPort;
    readonly processRunsRepo: ProcessRunsRepository | undefined;
    readonly run: SubtaskRun;
    readonly tailLines: number;
    readonly offsetLines?: number;
  },
  metaOut?: { logPath: string | null; totalLines: number; startIndex: number; hasMore: boolean },
): SubtaskLogEntry[] {
  const entries: Array<Omit<SubtaskLogEntry, 'seq'>> = [];
  const fallbackTs = input.run.finishedAt ?? input.run.startedAt;
  let primaryLogPath: string | null = null;

  if (input.run.processRunId !== null) {
    const processRun = input.processRunsRepo?.findById(input.run.processRunId) ?? null;
    const defaultPaths = resolveRunLogPaths(input.statePaths as StatePaths, input.run.processRunId);
    const agentJsonlPath = processRun?.logPath ?? defaultPaths.agentJsonlPath;
    const stderrLogPath = processRun?.stderrPath ?? defaultPaths.stderrLogPath;
    if (isRegularNonSymlinkFile(agentJsonlPath)) primaryLogPath = agentJsonlPath;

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

  const verifyPath = resolveVerifyLogFilePath({
    statePaths: input.statePaths,
    subtaskRunId: input.run.id,
  });
  if (verifyPath && isRegularNonSymlinkFile(verifyPath)) {
    primaryLogPath = verifyPath;
    for (const line of readLogLinesSafe(input.statePaths.logsDir, verifyPath))
      entries.push({ ts: fallbackTs, stream: 'verify', text: line });
  } else if (input.run.verifyOutputTail !== null && input.run.verifyOutputTail.length > 0) {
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

  const total = entries.length;
  const off = input.offsetLines;
  const tail = input.tailLines;
  const start =
    tail <= 0
      ? 0
      : off !== undefined
        ? Math.max(0, Math.min(total, off))
        : Math.max(0, total - tail);
  const end = tail <= 0 ? 0 : off !== undefined ? Math.min(total, start + tail) : total;
  if (metaOut) {
    metaOut.logPath = primaryLogPath;
    metaOut.totalLines = total;
    metaOut.hasMore = tail <= 0 ? total > 0 : off !== undefined ? end < total : start > 0;
  }
  return (tail <= 0 ? [] : entries.slice(start, end)).map((e, i) => ({ seq: start + i + 1, ...e }));
}

function readSubtaskRunLogPageFromDisk(input: {
  readonly statePaths: WorktreeStatePathsPort;
  readonly processRunsRepo: ProcessRunsRepository | undefined;
  readonly run: SubtaskRun;
  readonly tailLines: number;
  readonly offsetLines?: number;
}): SubtaskRunLogPage {
  const meta = { logPath: null as string | null, totalLines: 0, startIndex: 0, hasMore: false };
  return { entries: readSubtaskRunLogEntriesFromDisk(input, meta), ...meta };
}

export function createVerifyCommandRunner(deps?: {
  readonly worktreeSlotIsolation?: WorktreeSlotIsolationPort;
}): VerifyCommandRunnerPort {
  return {
    runVerifyCommandProcess: (input) =>
      runVerifyCommandProcess({
        ...input,
        ...(input.worktreeSlotIsolation === undefined && deps?.worktreeSlotIsolation !== undefined
          ? { worktreeSlotIsolation: deps.worktreeSlotIsolation }
          : {}),
      }),
    readSubtaskRunLogEntriesFromDisk,
    readSubtaskRunLogPageFromDisk,
  };
}

export const defaultVerifyCommandRunner: VerifyCommandRunnerPort = createVerifyCommandRunner();
