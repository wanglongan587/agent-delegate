import path from 'node:path';
import type { PermissionDecision, ToolCategory } from '@agent-delegate/contracts';
import {
  classifyTurnFailure,
  sanitizeNativeSessionId,
} from '../../../domain/runs/session-and-failure-policy.js';
import { resolveCodexSandboxPolicy } from '../../../ports/workspace-vcs.js';
import type {
  SessionOverlayFullPort as SessionOverlay,
  WorkspaceBaselinePort as WorkspaceBaseline,
} from '../../../ports/session-overlay.js';
import type {
  ManagedExitResult,
  ProcessSupervisorPort as ProcessSupervisor,
} from '../../../ports/process-supervisor.js';
import type { DriverProcessSpawnListener } from '../_shared/driver-process-info.js';
import { buildToolDescription } from '../_shared/driver-utils.js';
import { createCanonicalEvent } from '../core/event-stream.js';
import type { PermissionBroker } from '../core/permission-broker.js';
import {
  evaluatePermissionPolicy,
  type PermissionPolicyContext,
} from '../core/permission-policy.js';
import {
  computeSessionProcessFingerprint,
  type PooledSessionProcess,
  type SessionProcessPool,
} from '../core/session-process-pool.js';
import type { DriverTurnResult } from '../core/types.js';
import {
  CODEX_APP_SERVER_APPROVAL_METHOD,
  CODEX_APP_SERVER_FILE_CHANGE_APPROVAL_METHOD,
  CODEX_APP_SERVER_PERMISSIONS_APPROVAL_METHOD,
  CodexAppServerClient,
  type CodexTurnHandlers,
} from './codex-app-server-client.js';
import {
  CODEX_APP_SERVER_MCP_ELICITATION_METHOD,
  parseCodexServerApprovalRequest,
  toCodexApprovalDecision,
} from './codex-approval-parser.js';
import {
  CODEX_DRIVER_CAPABILITIES,
  CODEX_STDERR_TAIL_BYTES,
  CODEX_STOP_GRACE_MS,
  describeCodexBinaryMissing,
  isCodexBinaryMissing,
  readCodexStderrTail,
} from './codex-config-injector.js';
import {
  abortSignalPromise,
  type CodexTurnRuntime,
  finishCodexAborted,
  finishCodexCompleted,
  finishCodexFailed,
  finishCodexFromTerminal,
  finishCodexTimedOut,
  nowIso,
  usageFromCodexEvent,
} from './codex-exec-turn.js';
import { type CodexTurnTerminal, mapAppServerNotification } from './codex-notification-mapper.js';
import { JsonRpcRequestError } from './jsonrpc-lines.js';

export class FallbackSignalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FallbackSignalError';
  }
}

export class AbortedError extends Error {
  constructor(message = 'Turn aborted') {
    super(message);
    this.name = 'AbortedError';
  }
}

export class CodexPersistentProcess implements PooledSessionProcess {
  readonly fingerprint: string;
  readonly client: CodexAppServerClient;
  threadId: string;

  constructor(fingerprint: string, client: CodexAppServerClient, threadId: string) {
    this.fingerprint = fingerprint;
    this.client = client;
    this.threadId = threadId;
  }

  get processRunId(): string {
    return this.client.runId;
  }

  get pid(): number | null {
    return this.client.pid;
  }

  get logPath(): string | null {
    return this.client.logPath;
  }

  get stderrPath(): string | null {
    return this.client.stderrPath;
  }

  isAlive(): boolean {
    return this.client.isAlive;
  }

  async close(): Promise<void> {
    this.client.clearTurnHandlers();
    await this.client.close(CODEX_STOP_GRACE_MS);
  }
}

type TerminalOutcome =
  | { readonly kind: 'terminal'; readonly terminal: CodexTurnTerminal }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'transport_closed'; readonly exit: ManagedExitResult | null };

function refedSleep(ms: number): { promise: Promise<void>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return {
    promise,
    clear: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    },
  };
}

function classifyCodexStartupError(err: unknown, stderrTail: string, binary: string): Error {
  if (isCodexBinaryMissing(err, null, stderrTail)) {
    return new Error(describeCodexBinaryMissing(binary), { cause: err });
  }
  if (
    err instanceof JsonRpcRequestError &&
    (err.code === 'TIMEOUT' || err.code === 'TRANSPORT_CLOSED')
  ) {
    return new FallbackSignalError(err.message);
  }
  return err instanceof Error ? err : new Error(String(err));
}

function buildCodexTrustContext(rt: CodexTurnRuntime): PermissionPolicyContext {
  return {
    cwd: rt.req.cwd,
    trustMode: rt.req.trustMode,
    readOnly: rt.req.readOnly,
    workspaceBound: rt.req.workspaceBound,
    disableAllTools: rt.req.disableAllTools,
    interactiveApproval: true,
    allowPaths: rt.req.allowPaths,
    ...(rt.req.allowedMcpTools !== undefined ? { allowedMcpTools: rt.req.allowedMcpTools } : {}),
    ...(rt.req.subtaskId != null ? { isSubtaskTurn: true } : {}),
  };
}

async function handleCodexAppServerApproval(
  rt: CodexTurnRuntime,
  broker: PermissionBroker,
  client: CodexAppServerClient,
  request: {
    readonly id: string | number;
    readonly method: string;
    readonly params: Record<string, unknown>;
  },
): Promise<void> {
  if (
    request.method !== CODEX_APP_SERVER_APPROVAL_METHOD &&
    request.method !== CODEX_APP_SERVER_FILE_CHANGE_APPROVAL_METHOD &&
    request.method !== CODEX_APP_SERVER_PERMISSIONS_APPROVAL_METHOD &&
    request.method !== CODEX_APP_SERVER_MCP_ELICITATION_METHOD
  ) {
    await client.respondServerError(
      request.id,
      -32601,
      `Unsupported server request: ${request.method}`,
    );
    return;
  }
  const parsed = parseCodexServerApprovalRequest(request.method, request.params);
  if (parsed === null) {
    await client.respondServerError(request.id, -32602, 'Invalid approval request params.');
    return;
  }
  const respond = async (decision: PermissionDecision): Promise<void> => {
    if (request.method === CODEX_APP_SERVER_PERMISSIONS_APPROVAL_METHOD) {
      await client.respondPermissionsApproval(request.id, {
        permissions: decision === 'deny' ? {} : (parsed.requestedPermissions ?? {}),
        scope: decision === 'allow_session' ? 'session' : 'turn',
      });
    } else if (request.method === CODEX_APP_SERVER_MCP_ELICITATION_METHOD) {
      const acceptContent = parsed.mcpElicitationMode === 'url' ? null : {};
      if (decision === 'allow_session') {
        await client.respondMcpElicitation(request.id, {
          action: 'accept',
          content: acceptContent,
          _meta: { persist: 'session' },
        });
      } else if (decision === 'allow_once') {
        await client.respondMcpElicitation(request.id, {
          action: 'accept',
          content: acceptContent,
          _meta: null,
        });
      } else {
        await client.respondMcpElicitation(request.id, {
          action: 'decline',
          content: null,
          _meta: null,
        });
      }
    } else {
      await client.respondApproval(request.id, toCodexApprovalDecision(decision));
    }
  };
  if (rt.abortCtl.signal.aborted || rt.abortRequested || rt.timedOut) {
    await respond('deny');
    return;
  }

  const trustContext = buildCodexTrustContext(rt);
  if (request.method === CODEX_APP_SERVER_MCP_ELICITATION_METHOD) {
    const candidateToolNames: string[] = [parsed.toolName];
    if (parsed.mcpToolName !== undefined && parsed.mcpServerName !== undefined) {
      candidateToolNames.push(
        parsed.mcpToolName,
        `mcp__${parsed.mcpServerName.replace(/-/g, '_')}__${parsed.mcpToolName}`,
        `${parsed.mcpServerName}__${parsed.mcpToolName}`,
      );
    }
    let policy = evaluatePermissionPolicy({
      toolName: parsed.toolName,
      category: parsed.category,
      rawInput: parsed.rawInput,
      targetPaths: parsed.targetPaths,
      context: trustContext,
    });
    if (
      policy.decision === 'ask' &&
      trustContext.allowedMcpTools !== undefined &&
      trustContext.allowedMcpTools.length > 0
    ) {
      for (let i = 1; i < candidateToolNames.length; i += 1) {
        const altPolicy = evaluatePermissionPolicy({
          toolName: candidateToolNames[i]!,
          category: parsed.category,
          rawInput: parsed.rawInput,
          targetPaths: parsed.targetPaths,
          context: trustContext,
        });
        if (altPolicy.decision === 'deny' || altPolicy.decision === 'allow') {
          policy = altPolicy;
          break;
        }
      }
    }

    if (parsed.mcpServerName === 'agent-delegate') {
      await respond(policy.decision === 'allow' ? 'allow_session' : 'deny');
      return;
    }

    let decision: PermissionDecision;
    if (policy.decision === 'allow') {
      decision = 'allow_once';
    } else if (policy.decision === 'deny' || !CODEX_DRIVER_CAPABILITIES.interactiveApproval) {
      decision = 'deny';
    } else {
      const description =
        parsed.reason.length > 0
          ? parsed.reason
          : buildToolDescription(parsed.toolName, {
              targetPaths: parsed.targetPaths,
              cwdPaths: [],
            });
      const outcome = await broker.requestApproval({
        runId: rt.req.runId,
        sessionId: rt.req.sessionId,
        adapterId: 'codex',
        toolName: parsed.toolName,
        category: policy.category,
        description,
        targetPaths: parsed.targetPaths,
        rawInput: parsed.rawInput,
        processRunId: rt.processRunId,
        workspaceId: rt.req.workspaceId ?? null,
        channelId: rt.req.channelId ?? null,
        subtaskId: rt.req.subtaskId ?? null,
        agentId: rt.req.agentId ?? null,
        signal: rt.abortCtl.signal,
        onEvent: (ev) => {
          rt.queue.push(createCanonicalEvent(ev));
        },
      });
      decision =
        outcome.decision === 'allow_session'
          ? 'allow_session'
          : outcome.decision === 'allow_once'
            ? 'allow_once'
            : 'deny';
    }
    await respond(decision);
    return;
  }

  const categoriesToEvaluate: readonly ToolCategory[] =
    parsed.permissionCategories !== undefined && parsed.permissionCategories.length > 0
      ? parsed.permissionCategories
      : [parsed.category];
  const decisionRank = { allow: 0, ask: 1, deny: 2 } as const;
  let policy = evaluatePermissionPolicy({
    toolName: parsed.toolName,
    category: categoriesToEvaluate[0]!,
    rawInput: parsed.rawInput,
    ...(parsed.command !== undefined ? { command: parsed.command } : {}),
    targetPaths: parsed.targetPaths,
    context: trustContext,
  });
  for (let i = 1; i < categoriesToEvaluate.length; i += 1) {
    const next = evaluatePermissionPolicy({
      toolName: parsed.toolName,
      category: categoriesToEvaluate[i]!,
      rawInput: parsed.rawInput,
      ...(parsed.command !== undefined ? { command: parsed.command } : {}),
      targetPaths: parsed.targetPaths,
      context: trustContext,
    });
    if (decisionRank[next.decision] > decisionRank[policy.decision]) {
      policy = next;
    }
  }

  let decision: PermissionDecision;
  if (policy.decision === 'allow') {
    decision = 'allow_once';
  } else if (policy.decision === 'deny' || !CODEX_DRIVER_CAPABILITIES.interactiveApproval) {
    decision = 'deny';
  } else {
    const description =
      parsed.reason.length > 0
        ? parsed.reason
        : buildToolDescription(parsed.toolName, {
            targetPaths: parsed.targetPaths,
            cwdPaths: [],
            ...(parsed.command !== undefined ? { command: parsed.command } : {}),
          });
    const outcome = await broker.requestApproval({
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      adapterId: 'codex',
      toolName: parsed.toolName,
      category: policy.category,
      description,
      targetPaths: parsed.targetPaths,
      ...(parsed.command !== undefined ? { command: parsed.command } : {}),
      rawInput: parsed.rawInput,
      processRunId: rt.processRunId,
      workspaceId: rt.req.workspaceId ?? null,
      channelId: rt.req.channelId ?? null,
      subtaskId: rt.req.subtaskId ?? null,
      agentId: rt.req.agentId ?? null,
      signal: rt.abortCtl.signal,
      onEvent: (ev) => {
        rt.queue.push(createCanonicalEvent(ev));
      },
    });
    decision =
      outcome.decision === 'allow_session'
        ? 'allow_session'
        : outcome.decision === 'allow_once'
          ? 'allow_once'
          : 'deny';
  }
  await respond(decision);
}

interface CodexAppServerTurnDeps {
  readonly supervisor: ProcessSupervisor;
  readonly mounter: SessionOverlay;
  readonly broker: PermissionBroker;
  readonly initializeMs: number;
  readonly requestMs: number;
  readonly persistentSessionPool: boolean;
  readonly pool: SessionProcessPool<CodexPersistentProcess>;
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  readonly resetProcessState: (rt: CodexTurnRuntime) => void;
}

export async function runCodexAppServerTurn(
  deps: CodexAppServerTurnDeps,
  rt: CodexTurnRuntime,
  binary: string,
  resumeId: string | undefined,
  model: string | undefined,
  baseline: WorkspaceBaseline | null,
  allowPooledReuse = true,
): Promise<DriverTurnResult> {
  const queue = rt.queue;
  let currentThreadId: string | null = null;
  let currentTurnId: string | null = null;
  let terminal: CodexTurnTerminal | null = null;
  let terminalWaiters: Array<(t: CodexTurnTerminal) => void> = [];
  let transportClosedExit: ManagedExitResult | null = null;
  let transportClosed = false;
  let transportWaiters: Array<() => void> = [];
  let sawTextDelta = false;
  let sawThinkingDelta = false;

  const isCurrentTurn = (thread: unknown, turn: unknown): boolean => {
    if (currentThreadId === null || thread !== currentThreadId) {
      return false;
    }
    return turn === undefined || currentTurnId === null || turn === currentTurnId;
  };
  const waitTerminal = async (): Promise<TerminalOutcome> => {
    if (terminal !== null) {
      return { kind: 'terminal', terminal };
    }
    return new Promise<TerminalOutcome>((resolve) => {
      terminalWaiters.push((t) => resolve({ kind: 'terminal', terminal: t }));
    });
  };
  const waitForAbort = async (): Promise<TerminalOutcome> => {
    await abortSignalPromise(rt.abortCtl.signal);
    return { kind: 'aborted' };
  };
  const waitForTransportClosed = async (): Promise<TerminalOutcome> => {
    if (!transportClosed) {
      await new Promise<void>((resolve) => {
        transportWaiters.push(resolve);
      });
    }
    return { kind: 'transport_closed', exit: transportClosedExit };
  };

  const sandboxPolicy = resolveCodexSandboxPolicy({
    disableAllTools: rt.req.disableAllTools,
    workspaceBound: rt.req.workspaceBound,
    readOnly: rt.req.readOnly,
    trustMode: rt.req.trustMode,
  });

  const usePool = deps.persistentSessionPool && rt.req.persistentSession !== false;
  const codexHome =
    typeof rt.env['CODEX_HOME'] === 'string' && rt.env['CODEX_HOME'].trim().length > 0
      ? rt.env['CODEX_HOME'].trim()
      : undefined;
  const codexConfigPath = codexHome !== undefined ? path.join(codexHome, 'config.toml') : undefined;
  const fingerprint = usePool
    ? computeSessionProcessFingerprint({
        parts: {
          binary,
          cwd: rt.cwd,
          model: model ?? null,
          approvalPolicy: sandboxPolicy.approvalPolicy,
          sandboxMode: sandboxPolicy.sandboxMode,
          systemPrompt: rt.req.systemPrompt ?? null,
          fakeScenario: rt.env['FAKE_CODEX_SCENARIO'] ?? null,
          codexHome: codexHome ?? null,
        },
        configFilePaths: [codexConfigPath],
      })
    : '';

  const buildTurnHandlers = (getClient: () => CodexAppServerClient): CodexTurnHandlers => ({
    onNotification: (msg, frame) => {
      const mapped = mapAppServerNotification(msg, frame, {
        runId: rt.req.runId,
        sessionId: rt.req.sessionId,
        isCurrentTurn,
        sawTextDelta: () => sawTextDelta,
        sawThinkingDelta: () => sawThinkingDelta,
      });
      if (mapped.kind === 'events') {
        for (const ev of mapped.events) {
          if (ev.type === 'text_delta') {
            sawTextDelta = true;
            rt.text += ev.delta;
          } else if (ev.type === 'thinking_delta') {
            sawThinkingDelta = true;
          } else if (ev.type === 'usage_updated') {
            rt.usage = usageFromCodexEvent(ev);
          }
          queue.push(ev);
        }
      } else if (mapped.kind === 'terminal' && terminal === null) {
        terminal = mapped;
        rt.activeTurnId = null;
        for (const w of terminalWaiters) {
          w(mapped);
        }
        terminalWaiters = [];
      }
    },
    onServerRequest: (request) => {
      void handleCodexAppServerApproval(rt, deps.broker, getClient(), request);
    },
    onStderrChunk: (chunk) => {
      rt.stderrTail = (rt.stderrTail + chunk.toString('utf8')).slice(-CODEX_STDERR_TAIL_BYTES);
    },
    onTransportClosed: (exit) => {
      transportClosedExit = exit;
      transportClosed = true;
      for (const w of transportWaiters) {
        w();
      }
      transportWaiters = [];
    },
  });

  let pooled: CodexPersistentProcess | null =
    usePool && allowPooledReuse && rt.req.forkSession !== true
      ? await deps.pool.acquire(
          rt.req.sessionId,
          fingerprint,
          (entry) => resumeId === undefined || entry.threadId === resumeId,
        )
      : null;
  const reused = pooled !== null;
  let client: CodexAppServerClient;

  if (pooled !== null) {
    client = pooled.client;
    const rotated = client.rotateLogs(rt.req.runId);
    client.setTurnHandlers(buildTurnHandlers(() => client));
    currentThreadId = pooled.threadId;
    rt.nativeSessionId = sanitizeNativeSessionId(pooled.threadId);
    rt.processRunId = client.runId;
    rt.logPath = rotated.logPath;
    rt.stderrPath = rotated.stderrPath;
    try {
      deps.onProcessSpawned?.({
        processRunId: client.runId,
        driverRunId: rt.req.runId,
        logPath: rt.logPath ?? '',
        stderrPath: rt.stderrPath ?? '',
      });
    } catch {
      // Observer failures are isolated.
    }
  } else {
    let createdClient!: CodexAppServerClient;
    const handlers = buildTurnHandlers(() => createdClient);
    createdClient = new CodexAppServerClient({
      supervisor: deps.supervisor,
      runId: `${rt.req.runId}_appsrv`,
      binary,
      cwd: rt.cwd,
      env: rt.env,
      initializeTimeoutMs: deps.initializeMs,
      requestTimeoutMs: deps.requestMs,
      graceMs: CODEX_STOP_GRACE_MS,
      onNotification: handlers.onNotification,
      onServerRequest: handlers.onServerRequest,
      onStderrChunk: handlers.onStderrChunk,
      onTransportClosed: handlers.onTransportClosed,
    });
    client = createdClient;

    try {
      await client.start();
    } catch (err) {
      await client.kill();
      const exited = client.exit;
      rt.exitCode = exited?.exitCode ?? null;
      const exitStderr =
        exited !== null
          ? readCodexStderrTail(exited.stderrPath, client.stderrTail)
          : client.stderrTail;
      const missing =
        isCodexBinaryMissing(err, rt.exitCode, client.stderrTail) ||
        (exited !== null && isCodexBinaryMissing(null, exited.exitCode, exitStderr));
      if (missing) {
        rt.exitCode = null;
        throw new Error(describeCodexBinaryMissing(binary), { cause: err });
      }
      throw classifyCodexStartupError(err, client.stderrTail, binary);
    }

    rt.processRunId = client.runId;
    rt.logPath = client.logPath;
    rt.stderrPath = client.stderrPath;
  }

  let outcome: TerminalOutcome;
  try {
    if (rt.abortRequested || rt.timedOut) {
      if (reused && pooled !== null) {
        client.clearTurnHandlers();
        await deps.pool.release(rt.req.sessionId, pooled, true);
        pooled = null;
      }
      throw new AbortedError();
    }

    if (!reused) {
      const developerInstructions =
        rt.req.systemPrompt !== undefined && rt.req.systemPrompt.trim().length > 0
          ? rt.req.systemPrompt
          : undefined;
      let thread;
      if (resumeId !== undefined && rt.req.forkSession === true) {
        try {
          thread = await client.forkThread({
            threadId: resumeId,
            cwd: rt.cwd,
            model,
            approvalPolicy: sandboxPolicy.approvalPolicy,
            sandbox: sandboxPolicy.sandboxMode,
            ...(developerInstructions !== undefined ? { developerInstructions } : {}),
          });
        } catch (forkErr) {
          if (forkErr instanceof JsonRpcRequestError && forkErr.code === 'METHOD_NOT_FOUND') {
            thread = await client.resumeThread({
              threadId: resumeId,
              cwd: rt.cwd,
              model,
              approvalPolicy: sandboxPolicy.approvalPolicy,
              sandbox: sandboxPolicy.sandboxMode,
              ...(developerInstructions !== undefined ? { developerInstructions } : {}),
            });
          } else {
            throw forkErr;
          }
        }
      } else if (resumeId !== undefined) {
        thread = await client.resumeThread({
          threadId: resumeId,
          cwd: rt.cwd,
          model,
          approvalPolicy: sandboxPolicy.approvalPolicy,
          sandbox: sandboxPolicy.sandboxMode,
          ...(developerInstructions !== undefined ? { developerInstructions } : {}),
        });
      } else {
        thread = await client.startThread({
          cwd: rt.cwd,
          model,
          approvalPolicy: sandboxPolicy.approvalPolicy,
          sandbox: sandboxPolicy.sandboxMode,
          ...(developerInstructions !== undefined ? { developerInstructions } : {}),
        });
      }
      currentThreadId = thread.threadId;
      rt.nativeSessionId = sanitizeNativeSessionId(thread.threadId);
      if (usePool) {
        pooled = new CodexPersistentProcess(fingerprint, client, thread.threadId);
        await deps.pool.register(rt.req.sessionId, pooled);
      }
    }

    const turn = await client.startTurn({
      threadId: currentThreadId!,
      prompt: rt.req.prompt,
      ...(rt.req.images !== undefined && rt.req.images.length > 0 ? { images: rt.req.images } : {}),
      ...(rt.reasoningEffort !== undefined ? { effort: rt.reasoningEffort } : {}),
    });
    currentTurnId = turn.turnId;
    rt.activeClient = client;
    rt.activeThreadId = currentThreadId;
    rt.activeTurnId = currentTurnId;

    queue.push(
      createCanonicalEvent({
        type: 'turn_started',
        adapterId: 'codex',
        ...(rt.nativeSessionId !== null ? { nativeSessionId: rt.nativeSessionId } : {}),
        runId: rt.req.runId,
        sessionId: rt.req.sessionId,
        timestamp: nowIso(),
      }),
    );

    outcome = await Promise.race([waitTerminal(), waitForAbort(), waitForTransportClosed()]);
  } catch (err) {
    rt.activeTurnId = null;
    rt.activeClient = null;
    await client.kill();
    if (pooled !== null) {
      await deps.pool.release(rt.req.sessionId, pooled, false);
    }
    if (
      reused &&
      !rt.abortRequested &&
      !rt.timedOut &&
      err instanceof JsonRpcRequestError &&
      err.code === 'TRANSPORT_CLOSED'
    ) {
      deps.resetProcessState(rt);
      return runCodexAppServerTurn(deps, rt, binary, resumeId, model, baseline, false);
    }
    rt.exitCode = client.exit?.exitCode ?? null;
    throw err;
  }

  if (outcome.kind === 'transport_closed') {
    await client.idle();
    await client.close(CODEX_STOP_GRACE_MS);
    if (pooled !== null) {
      await deps.pool.release(rt.req.sessionId, pooled, false);
    }
    rt.exitCode = client.exit?.exitCode ?? outcome.exit?.exitCode ?? null;
    if (terminal !== null) {
      return finishCodexFromTerminal(rt, deps.mounter, terminal, baseline);
    }
    if (rt.timedOut && !rt.userAborted) {
      return finishCodexTimedOut(rt);
    }
    if (rt.abortRequested) {
      return finishCodexAborted(rt, null);
    }
    const stderr = rt.stderrTail.trim();
    const message =
      stderr.length > 0
        ? stderr
        : `codex app-server exited unexpectedly (code ${rt.exitCode ?? 'null'})`;
    const reason = classifyTurnFailure({
      aborted: false,
      timedOut: false,
      message,
      stderr,
      exitCode: rt.exitCode,
    });
    rt.stopReason = 'failed';
    return finishCodexFailed(rt, reason, message);
  }

  if (outcome.kind === 'aborted') {
    if (!rt.interruptSent && currentThreadId !== null && currentTurnId !== null) {
      rt.interruptSent = true;
      try {
        await client.interrupt({ threadId: currentThreadId, turnId: currentTurnId });
      } catch {
        // Process may already be gone.
      }
    }
    const grace = refedSleep(CODEX_STOP_GRACE_MS);
    const settled = await Promise.race([waitTerminal(), grace.promise.then(() => null)]);
    grace.clear();
    await client.kill();
    if (pooled !== null) {
      await deps.pool.release(rt.req.sessionId, pooled, false);
    }
    rt.exitCode = null;
    if (rt.timedOut && !rt.userAborted) {
      return finishCodexTimedOut(rt);
    }
    return finishCodexAborted(
      rt,
      settled !== null && settled.kind === 'terminal' ? settled.terminal : null,
    );
  }

  await client.idle();
  if (usePool && pooled !== null) {
    if (outcome.terminal.status === 'completed') {
      const result = await finishCodexCompleted(rt, deps.mounter, baseline);
      const keepWarm = result.status === 'completed' && client.isAlive;
      if (keepWarm) {
        client.clearTurnHandlers();
      }
      await deps.pool.release(rt.req.sessionId, pooled, keepWarm);
      return result;
    }
    await deps.pool.release(rt.req.sessionId, pooled, false);
    rt.exitCode = client.exit?.exitCode ?? null;
    return finishCodexFromTerminal(rt, deps.mounter, outcome.terminal, baseline);
  }

  await client.close(CODEX_STOP_GRACE_MS);
  rt.exitCode = client.exit?.exitCode ?? null;
  return finishCodexFromTerminal(rt, deps.mounter, outcome.terminal, baseline);
}
