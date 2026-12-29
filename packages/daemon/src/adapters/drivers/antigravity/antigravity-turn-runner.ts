import crypto from 'node:crypto';
import os from 'node:os';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import type {
  SessionOverlayFullPort as SessionOverlay,
  WorkspaceBaselinePort as WorkspaceBaseline,
} from '../../../ports/session-overlay.js';
import type {
  ManagedExitResult,
  ProcessSupervisorPort as ProcessSupervisor,
} from '../../../ports/process-supervisor.js';
import type { DriverProcessSpawnListener } from '../_shared/driver-process-info.js';
import type { JsonRpcNotification, JsonRpcServerRequest } from '../codex/jsonrpc-lines.js';
import { JsonRpcRequestError } from '../codex/jsonrpc-lines.js';
import {
  type AsyncEventQueue,
  classifyTurnFailure,
  computeSessionProcessFingerprint,
  createCanonicalEvent,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  evaluatePermissionPolicy,
  type PermissionBroker,
  type PermissionPolicyContext,
  type PooledSessionProcess,
  type SessionProcessPool,
} from '../core/index.js';
import { type AcpSessionConfigOption, AntigravityAcpClient } from './antigravity-acp-client.js';
import {
  buildAcpMcpServers,
  buildAcpPromptBlocks,
  buildAntigravityChildEnv,
  firstNonEmptyLine,
  resolveAntigravityBinary,
  resolveMatchingThoughtLevel,
} from './antigravity-config-injector.js';
import {
  type AcpMapperState,
  accumulateAcpUsage,
  createAcpMapperState,
  extractAcpPermissionOptions,
  isAntigravityMcpSchemaReadPath,
  mapAcpSessionUpdate,
  pickAcpPermissionOutcome,
  resolveAcpToolCallName,
  unwrapAntigravityMcpToolCall,
} from './antigravity-event-mapper.js';

const STOP_GRACE_MS = 3000;

export class AntigravityPersistentProcess implements PooledSessionProcess {
  readonly fingerprint: string;
  readonly client: AntigravityAcpClient;
  readonly acpSessionId: string;
  readonly configOptions: readonly AcpSessionConfigOption[];
  readonly systemPromptInjected: boolean;

  constructor(
    fingerprint: string,
    client: AntigravityAcpClient,
    acpSessionId: string,
    configOptions: readonly AcpSessionConfigOption[],
    systemPromptInjected: boolean,
  ) {
    this.fingerprint = fingerprint;
    this.client = client;
    this.acpSessionId = acpSessionId;
    this.configOptions = configOptions;
    this.systemPromptInjected = systemPromptInjected;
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
    await this.client.closeSession(this.acpSessionId).catch(() => {});
    await this.client.close(STOP_GRACE_MS);
  }
}

export interface ActiveAntigravityTurnState {
  readonly req: DriverTurnRequest;
  readonly abortCtl: AbortController;
  client: AntigravityAcpClient | null;
  acpSessionId: string | null;
  abortRequested: boolean;
  timedOut: boolean;
}

export interface AntigravityTurnRunnerDeps {
  readonly supervisor: Pick<ProcessSupervisor, 'spawnManaged'>;
  readonly mounter?: Pick<SessionOverlay, 'captureWorkspaceBaseline' | 'verifyAllowPaths'>;
  readonly broker: PermissionBroker;
  readonly env: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now: () => string;
  readonly persistentSessionPool: boolean;
  readonly pool: SessionProcessPool<AntigravityPersistentProcess>;
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  readonly detectSystemProxy?: () => string | null;
}

async function handleAntigravityServerRequest(
  broker: PermissionBroker,
  input: {
    readonly client: AntigravityAcpClient;
    readonly request: JsonRpcServerRequest;
    readonly req: DriverTurnRequest;
    readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
    readonly policyContext: PermissionPolicyContext;
    readonly allowMcpSchemaReads: boolean;
    readonly home: string;
    readonly signal: AbortSignal;
    readonly onPolicyDenied: () => void;
  },
): Promise<void> {
  const { client, request, req, queue, policyContext, allowMcpSchemaReads, home, signal } = input;
  if (request.method !== 'session/request_permission') {
    await client.respondError(request.id, -32601, `Unsupported client method: ${request.method}`);
    return;
  }

  const toolCall =
    typeof request.params['toolCall'] === 'object' &&
    request.params['toolCall'] !== null &&
    !Array.isArray(request.params['toolCall'])
      ? (request.params['toolCall'] as Record<string, unknown>)
      : {};
  const options = extractAcpPermissionOptions(request.params['options']);
  const rawToolName = resolveAcpToolCallName(toolCall);
  const rawInput = toolCall['rawInput'];
  const unwrapped = unwrapAntigravityMcpToolCall(rawToolName, rawInput);

  const decision = evaluatePermissionPolicy({
    toolName: unwrapped.effectiveToolName,
    rawInput: unwrapped.effectiveInput,
    context: policyContext,
  });

  if (
    decision.decision !== 'allow' &&
    allowMcpSchemaReads &&
    (decision.category === 'read' || decision.category === 'search') &&
    decision.targetPaths.length > 0 &&
    decision.targetPaths.every((tp) => isAntigravityMcpSchemaReadPath(tp, home))
  ) {
    await client.respondPermission(request.id, pickAcpPermissionOutcome(options, 'allow_once'));
    return;
  }

  if (decision.decision === 'allow') {
    await client.respondPermission(request.id, pickAcpPermissionOutcome(options, 'allow_once'));
    return;
  }

  if (decision.decision === 'deny') {
    input.onPolicyDenied();
    await client.respondPermission(request.id, pickAcpPermissionOutcome(options, 'deny'));
    return;
  }

  const description =
    decision.command !== undefined && decision.command.length > 0
      ? `Execute ${unwrapped.effectiveToolName}: ${decision.command}`
      : decision.targetPaths.length > 0
        ? `Invoke ${unwrapped.effectiveToolName} on ${decision.targetPaths.join(', ')}`
        : `Invoke tool ${unwrapped.effectiveToolName}`;

  const outcome = await broker.requestApproval({
    runId: req.runId,
    sessionId: req.sessionId,
    adapterId: 'antigravity',
    toolName: unwrapped.effectiveToolName,
    category: decision.category,
    description,
    targetPaths: decision.targetPaths,
    ...(decision.command !== undefined ? { command: decision.command } : {}),
    rawInput: unwrapped.effectiveInput,
    processRunId: client.runId,
    workspaceId: req.workspaceId ?? null,
    channelId: req.channelId ?? null,
    subtaskId: req.subtaskId ?? null,
    agentId: req.agentId ?? null,
    onEvent: (ev) => {
      queue.push(ev);
    },
    signal,
  });

  if (outcome.decision === 'deny' || outcome.expired) {
    input.onPolicyDenied();
  }
  await client.respondPermission(request.id, pickAcpPermissionOutcome(options, outcome.decision));
}

export async function runAntigravityTurnImpl(
  deps: AntigravityTurnRunnerDeps,
  req: DriverTurnRequest,
  queue: AsyncEventQueue<CanonicalAgentEvent>,
  state: ActiveAntigravityTurnState,
): Promise<DriverTurnResult> {
  const startedAt = Date.now();
  const baseEnv = req.env ?? deps.env;
  const home = deps.userHomeDir ?? baseEnv['USERPROFILE'] ?? baseEnv['HOME'] ?? os.homedir();
  const binary = resolveAntigravityBinary({
    ...(req.binaryPath !== undefined ? { binaryPath: req.binaryPath } : {}),
    env: baseEnv,
    userHomeDir: home,
  });
  const childEnv = buildAntigravityChildEnv(baseEnv, {
    userHomeDir: home,
    ...(deps.detectSystemProxy !== undefined ? { detectSystemProxy: deps.detectSystemProxy } : {}),
  });
  const effectiveCwd = req.cwd ?? req.sandboxDir ?? os.tmpdir();
  const mcpServers = buildAcpMcpServers(req);
  const systemPromptHash =
    req.systemPrompt !== undefined
      ? crypto.createHash('sha256').update(req.systemPrompt, 'utf8').digest('hex')
      : '';
  const fingerprint = computeSessionProcessFingerprint({
    parts: {
      binary,
      cwd: effectiveCwd,
      mcpEndpointUrl: req.mcpEndpointUrl ?? null,
      sessionMcpToken: req.sessionMcpToken ?? null,
      mcpSessionRole: req.mcpSessionRole ?? null,
      readOnly: req.readOnly === true,
      disableAllTools: req.disableAllTools === true,
      workspaceBound: req.workspaceBound !== false,
      trustMode: req.trustMode ?? 'sandbox_smart',
      systemPromptHash,
      model: req.model ?? null,
      reasoningEffort: req.reasoningEffort ?? null,
      allowPaths: [...(req.allowPaths ?? [])],
      allowWholeWorkspace: req.allowWholeWorkspace === true,
      skillPaths: [...(req.skillPaths ?? [])],
    },
    configFilePaths: req.mcpConfigPath !== undefined ? [req.mcpConfigPath] : undefined,
  });

  const mapperState: AcpMapperState = createAcpMapperState({
    runId: req.runId,
    sessionId: req.sessionId,
    adapterId: 'antigravity',
    now: deps.now,
  });

  const policyContext: PermissionPolicyContext = {
    ...(req.workspaceBound !== false ? { cwd: effectiveCwd } : {}),
    trustMode: req.trustMode ?? 'sandbox_smart',
    readOnly: req.readOnly === true,
    workspaceBound: req.workspaceBound !== false,
    disableAllTools: req.disableAllTools === true,
    interactiveApproval: true,
    ...(req.allowPaths !== undefined ? { allowPaths: req.allowPaths } : {}),
    ...(req.allowedMcpTools !== undefined ? { allowedMcpTools: req.allowedMcpTools } : {}),
    ...(req.subtaskId != null ? { isSubtaskTurn: true } : {}),
  };

  const allowMcpSchemaReads =
    req.allowedMcpTools !== undefined &&
    req.allowedMcpTools.length > 0 &&
    req.disableAllTools !== true;

  let transportClosedExit: ManagedExitResult | null = null;
  let transportClosed = false;
  let baseline: WorkspaceBaseline | null = null;
  let pooled: AntigravityPersistentProcess | null = null;
  let activeLogPath: string | null = null;
  let activeStderrPath: string | null = null;
  let reusedProcess = false;
  let keepWarm = false;
  let policyFailureKind: DriverTurnResult['policyFailureKind'];

  const attachHandlers = (client: AntigravityAcpClient): void => {
    client.setTurnHandlers({
      onNotification: (notification: JsonRpcNotification, frame) => {
        if (notification.method === 'session/update') {
          for (const ev of mapAcpSessionUpdate(notification.params, mapperState, frame)) {
            queue.push(ev);
          }
        }
      },
      onServerRequest: (request: JsonRpcServerRequest) => {
        void handleAntigravityServerRequest(deps.broker, {
          client,
          request,
          req,
          queue,
          policyContext,
          allowMcpSchemaReads,
          home,
          signal: state.abortCtl.signal,
          onPolicyDenied: () => {
            policyFailureKind = 'permission_denied';
          },
        });
      },
      onTransportClosed: (exit) => {
        transportClosed = true;
        transportClosedExit = exit;
      },
    });
  };

  const makeResult = (
    status: DriverTurnTerminalStatus,
    opts?: {
      readonly nativeSessionId?: string | null;
      readonly stopReason?: string;
      readonly errorMessage?: string;
      readonly failureReason?: DriverTurnResult['failureReason'];
      readonly outOfScopePaths?: readonly string[];
    },
  ): DriverTurnResult => {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const usage = mapperState.hasUsage
      ? {
          inputTokens: mapperState.inputTokens,
          outputTokens: mapperState.outputTokens,
          ...(mapperState.cachedInputTokens > 0
            ? { cachedInputTokens: mapperState.cachedInputTokens }
            : {}),
          ...(mapperState.reasoningTokens > 0
            ? { reasoningTokens: mapperState.reasoningTokens }
            : {}),
        }
      : undefined;
    return {
      runId: req.runId,
      sessionId: req.sessionId,
      adapterId: 'antigravity',
      status,
      nativeSessionId: opts?.nativeSessionId ?? pooled?.acpSessionId ?? state.acpSessionId ?? null,
      processRunId: pooled?.processRunId ?? `${req.runId}_acp`,
      logPath: activeLogPath ?? pooled?.logPath ?? null,
      stderrPath: activeStderrPath ?? pooled?.stderrPath ?? null,
      text: mapperState.accumulatedText,
      ...(opts?.stopReason !== undefined ? { stopReason: opts.stopReason } : {}),
      durationMs,
      exitCode: transportClosedExit?.exitCode ?? (status === 'completed' ? 0 : null),
      ...(opts?.failureReason !== undefined ? { failureReason: opts.failureReason } : {}),
      ...(opts?.errorMessage !== undefined ? { errorMessage: opts.errorMessage } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(opts?.outOfScopePaths !== undefined && opts.outOfScopePaths.length > 0
        ? { outOfScopePaths: opts.outOfScopePaths }
        : {}),
      ...(policyFailureKind !== undefined ? { policyFailureKind } : {}),
    };
  };

  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  if (req.timeoutMs !== undefined && req.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      state.timedOut = true;
      state.abortCtl.abort();
      if (state.client !== null && state.acpSessionId !== null) {
        void state.client.cancel(state.acpSessionId);
      }
    }, req.timeoutMs);
  }

  try {
    if (deps.mounter !== undefined && req.workspaceBound !== false && req.cwd !== undefined) {
      const suppliedBaseline = req.getPrecomputedBaseline?.() ?? req.precomputedBaseline;
      baseline =
        suppliedBaseline != null
          ? (suppliedBaseline as WorkspaceBaseline)
          : await deps.mounter.captureWorkspaceBaseline(req.cwd, {
              requireGitRepo: false,
              ...(req.skipNestedGitScan !== undefined
                ? { skipNestedGitScan: req.skipNestedGitScan }
                : {}),
            });
    }

    if (deps.persistentSessionPool && req.persistentSession !== false) {
      pooled = await deps.pool.acquire(
        req.sessionId,
        fingerprint,
        (entry) =>
          req.resumeNativeSessionId === undefined ||
          entry.acpSessionId === req.resumeNativeSessionId,
      );
    }

    if (pooled !== null) {
      reusedProcess = true;
      const rotated = pooled.client.rotateLogs(req.runId);
      activeLogPath = rotated.logPath;
      activeStderrPath = rotated.stderrPath;
      try {
        deps.onProcessSpawned?.({
          processRunId: pooled.client.runId,
          driverRunId: req.runId,
          logPath: rotated.logPath ?? '',
          stderrPath: rotated.stderrPath ?? '',
        });
      } catch {
        // Observer failures are isolated.
      }
      attachHandlers(pooled.client);
    } else {
      const client = new AntigravityAcpClient({
        supervisor: deps.supervisor,
        runId: `${req.runId}_acp`,
        binary,
        cwd: effectiveCwd,
        env: childEnv,
        graceMs: STOP_GRACE_MS,
        onNotification: () => {},
        onServerRequest: () => {},
      });
      attachHandlers(client);
      state.client = client;

      await client.start();
      activeLogPath = client.logPath;
      activeStderrPath = client.stderrPath;

      const sessionInfo =
        req.resumeNativeSessionId !== undefined
          ? await client.resumeOrLoadSession({
              sessionId: req.resumeNativeSessionId,
              cwd: effectiveCwd,
              mcpServers,
              ...(req.systemPrompt !== undefined ? { systemPrompt: req.systemPrompt } : {}),
            })
          : await client.newSession({
              cwd: effectiveCwd,
              mcpServers,
              ...(req.systemPrompt !== undefined ? { systemPrompt: req.systemPrompt } : {}),
            });

      if (
        sessionInfo.availableModeIds.length === 0 ||
        sessionInfo.availableModeIds.includes('default')
      ) {
        await client.setMode(sessionInfo.sessionId, 'default').catch(() => {});
      }
      if (req.model !== undefined) {
        await client.setModel(sessionInfo.sessionId, req.model);
      }
      if (req.reasoningEffort !== undefined) {
        const thoughtLevel = resolveMatchingThoughtLevel(
          req.reasoningEffort,
          sessionInfo.configOptions,
        );
        if (thoughtLevel !== null) {
          await client
            .setConfigOption(sessionInfo.sessionId, 'thought_level', thoughtLevel)
            .catch(() => {});
        }
      }

      pooled = new AntigravityPersistentProcess(
        fingerprint,
        client,
        sessionInfo.sessionId,
        sessionInfo.configOptions,
        sessionInfo.systemPromptInjected,
      );
      if (deps.persistentSessionPool && req.persistentSession !== false) {
        await deps.pool.register(req.sessionId, pooled);
      }
    }

    state.client = pooled.client;
    state.acpSessionId = pooled.acpSessionId;

    queue.push(
      createCanonicalEvent({
        type: 'turn_started',
        runId: req.runId,
        sessionId: req.sessionId,
        timestamp: deps.now(),
        adapterId: 'antigravity',
        nativeSessionId: pooled.acpSessionId,
      }),
    );

    if (state.abortRequested || state.timedOut) {
      const status = state.timedOut ? 'timed_out' : 'aborted';
      const reason = state.timedOut ? 'error' : 'aborted';
      const msg = state.timedOut ? 'Antigravity turn timed out.' : 'Turn aborted by user.';
      queue.push(
        createCanonicalEvent({
          type: 'turn_failed',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: deps.now(),
          reason,
          message: msg,
        }),
      );
      return makeResult(status, { failureReason: reason, errorMessage: msg });
    }

    const effectivePrompt =
      !reusedProcess &&
      !pooled.systemPromptInjected &&
      req.systemPrompt !== undefined &&
      req.systemPrompt.trim().length > 0
        ? `<system_instructions>\n${req.systemPrompt.trim()}\n</system_instructions>\n\n${req.prompt}`
        : req.prompt;

    const blocks = buildAcpPromptBlocks(effectivePrompt, req.images);
    const prevIn = mapperState.inputTokens;
    const prevOut = mapperState.outputTokens;
    const prevCached = mapperState.cachedInputTokens;
    const prevReasoning = mapperState.reasoningTokens;
    const promptRes = await pooled.client.prompt(pooled.acpSessionId, blocks, req.timeoutMs);
    await pooled.client.drainNotifications();
    accumulateAcpUsage(mapperState, promptRes.usage);
    if (
      mapperState.hasUsage &&
      (mapperState.inputTokens !== prevIn ||
        mapperState.outputTokens !== prevOut ||
        mapperState.cachedInputTokens !== prevCached ||
        mapperState.reasoningTokens !== prevReasoning)
    ) {
      queue.push(
        createCanonicalEvent({
          type: 'usage_updated',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: deps.now(),
          inputTokens: mapperState.inputTokens,
          outputTokens: mapperState.outputTokens,
          ...(mapperState.cachedInputTokens > 0
            ? { cachedInputTokens: mapperState.cachedInputTokens }
            : {}),
          ...(mapperState.reasoningTokens > 0
            ? { reasoningTokens: mapperState.reasoningTokens }
            : {}),
        }),
      );
    }

    if (state.timedOut) {
      const msg = `Antigravity turn timed out after ${req.timeoutMs}ms.`;
      queue.push(
        createCanonicalEvent({
          type: 'turn_failed',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: deps.now(),
          reason: 'error',
          message: msg,
        }),
      );
      return makeResult('timed_out', {
        stopReason: promptRes.stopReason,
        failureReason: 'error',
        errorMessage: msg,
      });
    }

    if (state.abortRequested || promptRes.stopReason === 'cancelled') {
      const msg = 'Turn aborted by user.';
      queue.push(
        createCanonicalEvent({
          type: 'turn_failed',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: deps.now(),
          reason: 'aborted',
          message: msg,
        }),
      );
      return makeResult('aborted', {
        stopReason: promptRes.stopReason,
        failureReason: 'aborted',
        errorMessage: msg,
      });
    }

    let allowPathsVerified = false;
    let verifiedChangedPaths: readonly string[] | undefined;
    if (baseline !== null && deps.mounter !== undefined && req.cwd !== undefined) {
      const allowWholeWorkspace =
        req.allowWholeWorkspace !== undefined
          ? req.allowWholeWorkspace === true &&
            req.readOnly !== true &&
            req.disableAllTools !== true
          : (req.allowPaths ?? []).length === 0 &&
            req.readOnly !== true &&
            req.disableAllTools !== true;
      const verification = await deps.mounter.verifyAllowPaths(
        req.cwd,
        baseline,
        req.allowPaths ?? [],
        {
          readOnly: req.readOnly === true || req.disableAllTools === true,
          allowWholeWorkspace,
          requireGitRepo: false,
          ...(req.skipNestedGitScan !== undefined
            ? { skipNestedGitScan: req.skipNestedGitScan }
            : {}),
        },
      );
      if (!verification.ok && verification.outOfScopePaths.length > 0) {
        const msg = `Out-of-scope file modifications detected: ${verification.outOfScopePaths.join(', ')}`;
        queue.push(
          createCanonicalEvent({
            type: 'turn_failed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: deps.now(),
            reason: 'error',
            message: msg,
          }),
        );
        keepWarm = false;
        return makeResult('failed', {
          stopReason: promptRes.stopReason,
          failureReason: 'error',
          errorMessage: msg,
          outOfScopePaths: verification.outOfScopePaths,
        });
      }
      allowPathsVerified = true;
      verifiedChangedPaths = verification.changedPaths;
    }

    keepWarm = deps.persistentSessionPool && req.persistentSession !== false && pooled.isAlive();
    queue.push(
      createCanonicalEvent({
        type: 'turn_completed',
        runId: req.runId,
        sessionId: req.sessionId,
        timestamp: deps.now(),
        nativeSessionId: pooled.acpSessionId,
        stopReason: promptRes.stopReason,
        durationMs: Math.max(0, Date.now() - startedAt),
      }),
    );
    return makeResult('completed', {
      stopReason: promptRes.stopReason,
      ...(allowPathsVerified ? { allowPathsVerified: true, verifiedChangedPaths } : {}),
    });
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const stderrTail = pooled?.client.stderrTail ?? state.client?.stderrTail ?? '';
    const failureReason = classifyTurnFailure({
      aborted: state.abortRequested,
      timedOut: state.timedOut,
      message: rawMessage,
      stderr: stderrTail,
      exitCode: (transportClosedExit as ManagedExitResult | null)?.exitCode ?? null,
    });
    const status: DriverTurnTerminalStatus = state.timedOut
      ? 'timed_out'
      : state.abortRequested
        ? 'aborted'
        : 'failed';
    const detail =
      transportClosed &&
      stderrTail.trim().length > 0 &&
      !rawMessage.includes(stderrTail.trim().slice(0, 40))
        ? `${rawMessage} (${firstNonEmptyLine(stderrTail) ?? stderrTail.trim().slice(0, 200)})`
        : err instanceof JsonRpcRequestError && err.rpcCode !== null
          ? `[ACP ${err.rpcCode}] ${rawMessage}`
          : rawMessage;

    queue.push(
      createCanonicalEvent({
        type: 'turn_failed',
        runId: req.runId,
        sessionId: req.sessionId,
        timestamp: deps.now(),
        reason: failureReason,
        message: detail,
      }),
    );
    return makeResult(status, {
      failureReason,
      errorMessage: detail,
    });
  } finally {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
    }
    deps.broker.expirePendingForRun(req.runId, 'Antigravity turn ended.');
    if (pooled !== null) {
      pooled.client.clearTurnHandlers();
      if (deps.persistentSessionPool && req.persistentSession !== false) {
        await deps.pool.release(req.sessionId, pooled, keepWarm);
      } else {
        await pooled.close();
      }
    } else if (state.client !== null) {
      state.client.clearTurnHandlers();
      await state.client.close(STOP_GRACE_MS);
    }
  }
}
