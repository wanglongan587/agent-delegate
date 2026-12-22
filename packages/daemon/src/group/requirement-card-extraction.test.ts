import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type AdapterDoctorStatus,
  type AdapterId,
  ADAPTER_IDS,
  type CanonicalAgentEvent,
  type Channel,
  DEFAULT_DRIVER_CAPABILITIES,
  type DoctorReport,
  type GroupRoom,
  type Message,
  type RequirementCard,
} from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../config/index.js';
import { DEFAULT_MIGRATIONS, SqliteStore } from '../db/index.js';
import { CodexQuotaClient } from '../doctor/codex-quota-client.js';
import { DoctorService } from '../doctor/doctor-service.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../drivers/core/event-stream.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnRequest,
  DriverTurnResult,
} from '../drivers/core/types.js';
import { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import { DriverRunService } from '../server/driver-run-service.js';
import {
  cleanupDir,
  createTempGitRepo,
  m3Api,
  makeIsolatedEnv,
  startM5Daemon,
} from '../server/m3-test-fixture.js';
import { DeltaEnvelopeRunner } from './delta-envelope.js';
import { GroupRouter } from './group-router.js';
import { GroupService } from './group-service.js';
import {
  parseExtractedRequirementCardOutput,
  selectExtractionAdapter,
  validateExtractedCodePath,
} from './requirement-card-extractor.js';
import { RequirementCardService } from './requirement-card-service.js';

const MOCK_CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

interface ScriptedTurnOutcome {
  readonly status: 'completed' | 'failed';
  readonly text?: string;
  readonly error?: string;
  readonly delayMs?: number;
  readonly hang?: boolean;
}

function makeScriptedDriver(
  adapterId: AdapterId,
  options: {
    readonly installed?: boolean;
    readonly authStatus?: AdapterDoctorStatus['authStatus'];
    readonly availableModels?: readonly string[];
    readonly quotaBlocked?: boolean;
    readonly onTurn?: (req: DriverTurnRequest) => ScriptedTurnOutcome;
  } = {},
): { readonly driver: AgentDriver; readonly requests: DriverTurnRequest[]; readonly disposedSessions: string[] } {
  const requests: DriverTurnRequest[] = [];
  const disposedSessions: string[] = [];

  const driver: AgentDriver = {
    adapterId,
    capabilities: MOCK_CAPS,
    async probe() {
      const installed = options.installed ?? true;
      return {
        adapterId,
        installed,
        executablePath: installed ? `/bin/fake-${adapterId}` : null,
        version: installed ? '1.0.0' : null,
        authStatus: options.authStatus ?? (installed ? 'authenticated' : 'unknown'),
        availableModels: [...(options.availableModels ?? [])],
        capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
        ...(options.quotaBlocked === true
          ? {
              quota: {
                adapterId,
                fetchedAt: '2026-12-21T00:00:00.000Z',
                primary: null,
                secondary: null,
                blocked: true,
              },
            }
          : {}),
      };
    },
    startTurn(req: DriverTurnRequest): DriverTurnHandle {
      requests.push(req);
      const outcome: ScriptedTurnOutcome = options.onTurn?.(req) ?? {
        status: 'completed',
        text: '{}',
      };
      const queue: CanonicalAgentEvent[] = [];
      let closed = false;
      let notify: (() => void) | null = null;
      let aborted = false;
      let resolveResult!: (res: DriverTurnResult) => void;
      const result = new Promise<DriverTurnResult>((resolve) => {
        resolveResult = resolve;
      });
      const wake = () => {
        if (notify !== null) {
          const fn = notify;
          notify = null;
          fn();
        }
      };
      const finalize = (res: DriverTurnResult, events: readonly CanonicalAgentEvent[]) => {
        if (closed) {
          return;
        }
        queue.push(...events);
        closed = true;
        wake();
        resolveResult(res);
      };

      const started = createCanonicalEvent({
        type: 'turn_started',
        runId: req.runId,
        sessionId: req.sessionId,
        timestamp: new Date().toISOString(),
        adapterId,
      });

      const emitOutcome = () => {
        if (aborted) {
          return;
        }
        if (outcome.status === 'completed') {
          const text = outcome.text ?? '';
          finalize(
            {
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId,
              status: 'completed',
              nativeSessionId: `native_${req.sessionId}`,
              processRunId: req.runId,
              logPath: null,
              stderrPath: null,
              text,
              durationMs: 1,
              exitCode: 0,
            },
            [
              started,
              createCanonicalEvent({
                type: 'text_delta',
                runId: req.runId,
                sessionId: req.sessionId,
                timestamp: new Date().toISOString(),
                delta: text,
              }),
              createCanonicalEvent({
                type: 'turn_completed',
                runId: req.runId,
                sessionId: req.sessionId,
                timestamp: new Date().toISOString(),
                nativeSessionId: `native_${req.sessionId}`,
              }),
            ],
          );
        } else {
          const error = outcome.error ?? 'CLI exited with code 1';
          finalize(
            {
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId,
              status: 'failed',
              nativeSessionId: null,
              processRunId: req.runId,
              logPath: null,
              stderrPath: null,
              text: '',
              errorMessage: error,
              failureReason: 'error',
              durationMs: 1,
              exitCode: 1,
            },
            [
              started,
              createCanonicalEvent({
                type: 'turn_failed',
                runId: req.runId,
                sessionId: req.sessionId,
                timestamp: new Date().toISOString(),
                reason: 'error',
                message: error,
              }),
            ],
          );
        }
      };

      if (!outcome.hang) {
        if (outcome.delayMs !== undefined && outcome.delayMs > 0) {
          setTimeout(emitOutcome, outcome.delayMs).unref?.();
        } else {
          queueMicrotask(emitOutcome);
        }
      }

      async function* eventsIter(): AsyncIterableIterator<CanonicalAgentEvent> {
        for (;;) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          if (closed) {
            return;
          }
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
      }

      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events: eventsIter(),
        result,
        async abort() {
          aborted = true;
          finalize(
            {
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId,
              status: 'aborted',
              nativeSessionId: null,
              processRunId: req.runId,
              logPath: null,
              stderrPath: null,
              text: '',
              durationMs: 1,
              exitCode: null,
            },
            [started],
          );
        },
      };
    },
    async resolvePermission() {},
    async disposeSession(sessionId: string) {
      disposedSessions.push(sessionId);
    },
  };

  return { driver, requests, disposedSessions };
}

async function createExtractionHarness(config: {
  readonly drivers: ReadonlyArray<ReturnType<typeof makeScriptedDriver>>;
  readonly extractionTimeoutMs?: number;
  readonly scanDoctor?: boolean;
}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-req-extract-'));
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'validator.ts'), 'export const ok = true;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# test repo\n', 'utf8');

  const { paths: statePaths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
  const store = new SqliteStore({ dbPath: ':memory:' });
  const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
  const permissionBroker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker, daemonToken });
  const mounter = new SandboxMounter({ statePaths, daemonToken, userHomeDir: tmp });
  const registry = new DriverRegistry();
  for (const entry of config.drivers) {
    registry.register(entry.driver);
  }

  const doctor = new DoctorService({
    registry,
    quotaClient: new CodexQuotaClient({ userHomeDir: tmp }),
    stateDir: statePaths.stateDir,
    supervisorBackend: 'process_group',
    sqliteWal: true,
    userHomeDir: tmp,
  });
  if (config.scanDoctor !== false) {
    await doctor.scan();
  }

  const driverRunService = new DriverRunService({
    registry,
    mounter,
    permissionBroker,
    mcpServer,
    eventBus,
    getBaseUrl: () => 'http://127.0.0.1:0',
    daemonToken,
    workspacesRepo: store.repos.workspaces,
    rosterAgentsRepo: store.repos.rosterAgents,
    skillsIndexRepo: store.repos.skillsIndex,
    statePaths,
    userHomeDir: tmp,
    keepCompletedSessions: true,
  });

  const envelopeRunner = new DeltaEnvelopeRunner({
    roomAgentSessionsRepo: store.repos.roomAgentSessions,
    messagesRepo: store.repos.messages,
    driverRunService,
    statePaths,
    isStoreOpen: () => store.isOpen,
  });
  const router = new GroupRouter({ driverRunService, doctorService: doctor });
  const groupService = new GroupService({
    withTransaction: store.withTransaction.bind(store),
    workspacesRepo: store.repos.workspaces,
    channelsRepo: store.repos.channels,
    channelMembersRepo: store.repos.channelMembers,
    messagesRepo: store.repos.messages,
    roomAgentSessionsRepo: store.repos.roomAgentSessions,
    rosterAgentsRepo: store.repos.rosterAgents,
    skillsIndexRepo: store.repos.skillsIndex,
    eventBus,
    driverRunService,
    envelopeRunner,
    router,
    isStoreOpen: () => store.isOpen,
  });

  const requirementCards = new RequirementCardService({
    requirementCardsRepo: store.repos.requirementCards,
    channelsRepo: store.repos.channels,
    channelMembersRepo: store.repos.channelMembers,
    messagesRepo: store.repos.messages,
    rosterAgentsRepo: store.repos.rosterAgents,
    workspacesRepo: store.repos.workspaces,
    driverRunService,
    doctorService: doctor,
    groups: groupService,
    ...(config.extractionTimeoutMs !== undefined
      ? { extractionTimeoutMs: config.extractionTimeoutMs }
      : {}),
    isStoreOpen: () => store.isOpen,
  });

  const cleanup = async () => {
    requirementCards.abortAll();
    groupService.abortAll();
    await driverRunService.disposeAll();
    await Promise.allSettled([requirementCards.whenIdle(), groupService.whenIdle()]);
    mcpServer.close();
    permissionBroker.disposeAll();
    eventBus.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  };

  return { tmp, repoDir, store, doctor, groupService, requirementCards, cleanup };
}

function seedDiscussedRoom(
  harness: Awaited<ReturnType<typeof createExtractionHarness>>,
  options: { readonly adapterId?: AdapterId; readonly repoPath?: string | null } = {},
) {
  const ws = harness.store.repos.workspaces.create({
    id: 'ws_ext',
    name: 'Extraction WS',
    repoPath: options.repoPath === undefined ? harness.repoDir : options.repoPath,
  });
  const alice = harness.store.repos.rosterAgents.create({
    id: 'ag_alice',
    displayName: 'Alice',
    adapterId: options.adapterId ?? 'claude-code',
  });
  const bob = harness.store.repos.rosterAgents.create({
    id: 'ag_bob',
    displayName: 'Bob',
    adapterId: options.adapterId ?? 'claude-code',
  });
  const room = harness.groupService.createChannel(ws.id, {
    type: 'group',
    title: '原始圆桌标题',
    members: [
      { rosterAgentId: alice.id, roleInRoom: 'Architect' },
      { rosterAgentId: bob.id, roleInRoom: 'Reviewer' },
    ],
  }) as GroupRoom;

  harness.store.repos.messages.create({
    channelId: room.id,
    senderType: 'user',
    content: '@Alice 评估 src/validator.ts 的路径校验方案，这次不做 UI 重绘。',
    metadata: { mentionedAgentIds: [alice.id] },
    createdAt: '2026-12-21T10:00:00.000Z',
  });
  harness.store.repos.messages.create({
    channelId: room.id,
    senderType: 'agent',
    senderAgentId: alice.id,
    content: '同意在 src/validator.ts 中使用 realpath 校验并保留确定性降级；UI 重绘明确排除。@Bob 你怎么看？',
    metadata: {
      inspectedFiles: ['src/meta-only.ts'],
      changedFiles: [{ path: 'src/meta-changed.ts', status: 'modified', added: 2, removed: 1 }],
    },
    createdAt: '2026-12-21T10:01:00.000Z',
  });

  return { ws, room, alice, bob };
}

function makeDoctorReport(adapters: ReadonlyArray<{
  readonly adapterId: AdapterId;
  readonly installed: boolean;
  readonly authStatus: AdapterDoctorStatus['authStatus'];
  readonly quotaBlocked?: boolean;
}>): DoctorReport {
  return {
    ok: adapters.some((a) => a.installed && a.authStatus === 'authenticated' && !a.quotaBlocked),
    scannedAt: '2026-12-21T10:00:00.000Z',
    host: {
      platform: process.platform,
      arch: process.arch,
      release: '6.6.0',
      nodeVersion: process.versions.node,
      isWsl: false,
    },
    supervisorBackend: 'process_group',
    sqliteWal: true,
    stateDir: '/tmp/state',
    git: { installed: true, executablePath: '/usr/bin/git', version: '2.43.0' },
    adapters: adapters.map((a) => ({
      adapterId: a.adapterId,
      installed: a.installed,
      executablePath: a.installed ? `/usr/bin/${a.adapterId}` : null,
      version: a.installed ? '1.0.0' : null,
      authStatus: a.authStatus,
      availableModels: [],
      capabilities: DEFAULT_DRIVER_CAPABILITIES[a.adapterId],
      ...(a.quotaBlocked === true
        ? {
            quota: {
              adapterId: a.adapterId,
              fetchedAt: '2026-12-21T10:00:00.000Z',
              primary: null,
              secondary: null,
              blocked: true,
            },
          }
        : {}),
    })),
    readyAdapterCount: adapters.filter((a) => a.installed && a.authStatus === 'authenticated' && !a.quotaBlocked).length,
    totalAdapterCount: adapters.length,
  } as DoctorReport;
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 20_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null) {
      return val;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

describe('需求卡结构化提取（extractor 纯函数与 V12 迁移）', () => {
  it('parseExtractedRequirementCardOutput 支持纯 JSON、code fence、正文内 JSON 与部分字段，并拒绝非法结构', () => {
    const plain = parseExtractedRequirementCardOutput(
      JSON.stringify({
        title: '路径校验方案',
        backgroundGoal: '收敛路径安全校验',
        agreedDecisions: ['使用 realpath'],
        excludedScope: ['不做 UI 重绘'],
        unresolved: ['Windows 符号链接测试待补充'],
        relatedCodePaths: ['src/validator.ts'],
      }),
    );
    assert.equal(plain.ok, true);
    if (plain.ok) {
      assert.deepEqual(plain.data.agreedDecisions, ['使用 realpath']);
    }

    const fenced = parseExtractedRequirementCardOutput(
      '好的，提取结果如下：\n```json\n{"agreedDecisions":["保留降级基线"],"excludedScope":[]}\n```\n完成。',
    );
    assert.equal(fenced.ok, true);
    if (fenced.ok) {
      assert.deepEqual(fenced.data.agreedDecisions, ['保留降级基线']);
      assert.equal(fenced.data.title, undefined);
    }

    assert.equal(parseExtractedRequirementCardOutput('不是 JSON').ok, false);
    assert.equal(parseExtractedRequirementCardOutput('{"target":"ag_1","confidence":"high"}').ok, false);
    assert.equal(parseExtractedRequirementCardOutput('{"agreedDecisions":"not-an-array"}').ok, false);
    assert.equal(parseExtractedRequirementCardOutput('{"agreedDecisions":[123]}').ok, false);
    assert.equal(
      parseExtractedRequirementCardOutput(
        'Echo: {"title":"string","backgroundGoal":"string","agreedDecisions":["string"],"excludedScope":["string"],"unresolved":["string"],"relatedCodePaths":["string"]}',
      ).ok,
      false,
    );
  });

  it('validateExtractedCodePath 拒绝穿越、URL、幻觉路径与工作区外绝对路径，允许真实提及且存在的路径', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-path-val-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src', 'validator.ts'), 'export {};\n', 'utf8');
      const realRepo = fs.realpathSync(tmp);
      const corpus = '讨论了 src/validator.ts#L10 以及 README.md，还有 src/missing.ts';
      const meta = new Set(['src/meta-only.ts']);

      assert.equal(
        validateExtractedCodePath({
          rawPath: '`src/validator.ts#L10`',
          repoPath: tmp,
          realRepoPath: realRepo,
          metadataPathSet: meta,
          normalizedTranscriptCorpus: corpus,
        }),
        'src/validator.ts',
      );
      assert.equal(
        validateExtractedCodePath({
          rawPath: 'src/meta-only.ts',
          repoPath: tmp,
          realRepoPath: realRepo,
          metadataPathSet: meta,
          normalizedTranscriptCorpus: '',
        }),
        'src/meta-only.ts',
      );
      // 提及但磁盘不存在 -> 拒绝
      assert.equal(
        validateExtractedCodePath({
          rawPath: 'src/missing.ts',
          repoPath: tmp,
          realRepoPath: realRepo,
          metadataPathSet: meta,
          normalizedTranscriptCorpus: corpus,
        }),
        null,
      );
      // 穿越 / URL / 未提及 -> 拒绝
      for (const bad of ['../secret.txt', 'https://example.com/a.ts', 'src/other.ts']) {
        assert.equal(
          validateExtractedCodePath({
            rawPath: bad,
            repoPath: tmp,
            realRepoPath: realRepo,
            metadataPathSet: meta,
            normalizedTranscriptCorpus: corpus,
          }),
          null,
        );
      }
      // 虚拟无 repo 工作区：允许原文提及的合法相对路径，拒绝未提及路径
      assert.equal(
        validateExtractedCodePath({
          rawPath: 'src/missing.ts',
          repoPath: null,
          realRepoPath: null,
          metadataPathSet: meta,
          normalizedTranscriptCorpus: corpus,
        }),
        'src/missing.ts',
      );
      assert.equal(
        validateExtractedCodePath({
          rawPath: 'src/hallucinated.ts',
          repoPath: null,
          realRepoPath: null,
          metadataPathSet: meta,
          normalizedTranscriptCorpus: corpus,
        }),
        null,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('selectExtractionAdapter 优先圆桌成员可用引擎，并跳过未安装/未登录/额度阻断引擎', () => {
    const report = makeDoctorReport([
      { adapterId: 'claude-code', installed: true, authStatus: 'unauthenticated' },
      { adapterId: 'codex', installed: true, authStatus: 'authenticated', quotaBlocked: true },
      { adapterId: 'pi', installed: true, authStatus: 'authenticated' },
      { adapterId: 'opencode', installed: true, authStatus: 'unknown' },
    ]);
    assert.equal(
      selectExtractionAdapter({
        roomMembers: [
          { rosterAgentId: 'a', displayName: 'A', adapterId: 'codex', model: null, enabled: true },
          { rosterAgentId: 'b', displayName: 'B', adapterId: 'pi', model: null, enabled: true },
        ],
        doctorReport: report,
      }),
      'pi',
    );

    const unknownOnly = makeDoctorReport([
      { adapterId: 'claude-code', installed: false, authStatus: 'unknown' },
      { adapterId: 'codex', installed: true, authStatus: 'unauthenticated' },
      { adapterId: 'opencode', installed: true, authStatus: 'unknown' },
      { adapterId: 'pi', installed: false, authStatus: 'unknown' },
    ]);
    assert.equal(
      selectExtractionAdapter({
        roomMembers: [],
        doctorReport: unknownOnly,
      }),
      'opencode',
    );

    const noneUsable = makeDoctorReport(
      ADAPTER_IDS.map((adapterId) => ({ adapterId, installed: false, authStatus: 'unknown' })),
    );
    assert.equal(
      selectExtractionAdapter({
        roomMembers: [],
        doctorReport: noneUsable,
      }),
      null,
    );
  });

  it('V12 迁移对旧表无损升级并支持 extraction_meta_json 持久化回读', () => {
    const store = new SqliteStore({
      dbPath: ':memory:',
      migrations: DEFAULT_MIGRATIONS.slice(0, 11),
    });
    try {
      store.repos.workspaces.create({ id: 'ws_v12', name: 'V12 WS' });
      const now = '2026-12-21T00:00:00.000Z';
      store.run(
        `INSERT INTO channels (id, workspace_id, type, title, room_mode, max_auto_turns, auto_turns_remaining, is_paused_for_user, created_at, updated_at)
         VALUES ('ch_v12', 'ws_v12', 'group', 'Legacy Room', 'consensus', 3, 3, 0, ?, ?)`,
        now,
        now,
      );
      store.run(
        `INSERT INTO requirement_cards (
           id, workspace_id, source_group_room_id, target_planner_channel_id, source_message_ids_json,
           title, background_goal, agreed_decisions_json, excluded_scope_json, unresolved_json,
           related_code_paths_json, status, created_at, updated_at
         ) VALUES ('card_legacy', 'ws_v12', 'ch_v12', NULL, '[1]', 'Legacy', 'Goal', '[]', '[]', '[]', '[]', 'draft', ?, ?)`,
        now,
        now,
      );

      store.runMigrations(DEFAULT_MIGRATIONS);
      assert.equal(store.listAppliedMigrations().at(-1)?.version, 12);

      const legacy = store.repos.requirementCards.findById('card_legacy');
      assert.ok(legacy !== null);
      assert.equal(legacy.extraction, undefined);

      store.repos.requirementCards.create({
        id: 'card_new',
        workspaceId: 'ws_v12',
        sourceGroupRoomId: 'ch_v12',
        sourceMessageIds: [1],
        title: 'New Card',
        backgroundGoal: 'New Goal',
        agreedDecisions: ['D1'],
        excludedScope: ['E1'],
        unresolved: [],
        relatedCodePaths: [],
        extraction: {
          mode: 'llm',
          adapterId: 'claude-code',
          model: 'haiku',
          extractedAt: now,
        },
        createdAt: now,
      });
      const reloaded = store.repos.requirementCards.findById('card_new');
      assert.deepEqual(reloaded?.extraction, {
        mode: 'llm',
        adapterId: 'claude-code',
        model: 'haiku',
        extractedAt: now,
      });
    } finally {
      store.close();
    }
  });
});

describe('RequirementCardService · 只读 CLI 提取与诚实降级', { timeout: 60_000 }, () => {
  it('正常提取全字段、合并去重未决与路径、过滤幻觉路径，并强制只读无工具不污染 events_log', async () => {
    const claude = makeScriptedDriver('claude-code', {
      availableModels: ['claude-sonnet-4-5', 'claude-haiku-4-5'],
      onTurn: () => ({
        status: 'completed',
        text: JSON.stringify({
          title: '路径安全校验方案',
          backgroundGoal: '收口路径穿越防护并明确本期边界',
          agreedDecisions: ['使用 realpath 校验', '使用 realpath 校验', '保留确定性降级'],
          excludedScope: ['不做 UI 重绘'],
          unresolved: ['Windows 符号链接用例待补充', '你点名了Bob，Bob此后还没有发言'],
          relatedCodePaths: ['src/validator.ts', 'src/meta-only.ts', 'src/hallucinated.ts', '../outside.ts'],
        }),
      }),
    });
    const harness = await createExtractionHarness({ drivers: [claude] });
    try {
      const { room } = seedDiscussedRoom(harness);
      const seqBeforeExtract = harness.store.repos.eventsLog.getLatestSeqId();
      const card = await harness.requirementCards.createFromRoom(room.id, {});

      assert.equal(claude.requests.length, 1);
      const req = claude.requests[0]!;
      assert.equal(req.disableAllTools, true);
      assert.equal(req.workspaceBound, false);
      assert.equal(req.readOnly, true);
      assert.equal(req.model, 'claude-haiku-4-5');
      assert.ok(claude.disposedSessions.includes(req.sessionId), '临时提取会话结束后必须清理');
      assert.equal(harness.store.repos.eventsLog.getLatestSeqId(), seqBeforeExtract, '提取回合不得污染 events_log');

      assert.equal(card.extraction?.mode, 'llm');
      assert.equal(card.extraction?.adapterId, 'claude-code');
      assert.equal(card.extraction?.model, 'claude-haiku-4-5');
      assert.equal(card.title, '路径安全校验方案');
      assert.equal(card.backgroundGoal, '收口路径穿越防护并明确本期边界');
      assert.deepEqual(card.agreedDecisions, ['使用 realpath 校验', '保留确定性降级']);
      assert.deepEqual(card.excludedScope, ['不做 UI 重绘']);
      assert.ok(card.unresolved.some((u) => /Bob/.test(u)));
      assert.ok(card.unresolved.includes('Windows 符号链接用例待补充'));
      assert.deepEqual(card.relatedCodePaths, ['src/meta-only.ts', 'src/meta-changed.ts', 'src/validator.ts']);

      const handoff = await harness.requirementCards.handoff(card.id);
      assert.match(handoff.message.content, /使用 realpath 校验/);
      assert.match(handoff.message.content, /不做 UI 重绘/);
      assert.doesNotMatch(handoff.message.content, /本轮未能从对话中确定/);
      assert.doesNotMatch(handoff.message.content, /已降级为确定性基线/);
    } finally {
      await harness.cleanup();
    }
  });

  it('code fence / 部分字段容错，且无共识时 agreedDecisions/excludedScope 诚实为空', async () => {
    const claude = makeScriptedDriver('claude-code', {
      onTurn: () => ({
        status: 'completed',
        text: '说明文字\n```json\n{"agreedDecisions":[],"excludedScope":[],"unresolved":["仍在争论方案"]}\n```',
      }),
    });
    const harness = await createExtractionHarness({ drivers: [claude] });
    try {
      const { room } = seedDiscussedRoom(harness);
      const card = await harness.requirementCards.createFromRoom(room.id, {});
      assert.equal(card.extraction?.mode, 'llm');
      assert.equal(card.title, room.title);
      assert.equal(card.backgroundGoal, '@Alice 评估 src/validator.ts 的路径校验方案，这次不做 UI 重绘。');
      assert.deepEqual(card.agreedDecisions, []);
      assert.deepEqual(card.excludedScope, []);
      assert.ok(card.unresolved.includes('仍在争论方案'));

      const handoff = await harness.requirementCards.handoff(card.id);
      assert.match(handoff.message.content, /本轮未能从对话中确定/);
      assert.doesNotMatch(handoff.message.content, /已降级为确定性基线/);
    } finally {
      await harness.cleanup();
    }
  });

  it('超时 / 非法 JSON / CLI 异常 / 无可用引擎均诚实降级并记录 reasonCode，不伪造数据', async () => {
    // 1. Timeout
    const hanging = makeScriptedDriver('claude-code', { onTurn: () => ({ status: 'completed', hang: true }) });
    const hTimeout = await createExtractionHarness({ drivers: [hanging], extractionTimeoutMs: 120 });
    try {
      const { room } = seedDiscussedRoom(hTimeout);
      const card = await hTimeout.requirementCards.createFromRoom(room.id, {});
      assert.equal(card.extraction?.mode, 'fallback');
      assert.equal(card.extraction?.reasonCode, 'timeout');
      assert.deepEqual(card.agreedDecisions, []);
      assert.deepEqual(card.excludedScope, []);
      assert.deepEqual(card.relatedCodePaths, ['src/meta-only.ts', 'src/meta-changed.ts']);

      const handoff = await hTimeout.requirementCards.handoff(card.id);
      assert.match(handoff.message.content, /提取状态：已降级为确定性基线（提取超时）/);
    } finally {
      await hTimeout.cleanup();
    }

    // 2. Invalid JSON
    const badJson = makeScriptedDriver('claude-code', {
      onTurn: () => ({ status: 'completed', text: '抱歉，我无法输出 JSON。' }),
    });
    const hBad = await createExtractionHarness({ drivers: [badJson] });
    try {
      const { room } = seedDiscussedRoom(hBad);
      const card = await hBad.requirementCards.createFromRoom(room.id, {});
      assert.equal(card.extraction?.mode, 'fallback');
      assert.equal(card.extraction?.reasonCode, 'invalid_output');
      assert.deepEqual(card.agreedDecisions, []);
      assert.deepEqual(card.excludedScope, []);
    } finally {
      await hBad.cleanup();
    }

    // 3. CLI exit error
    const failing = makeScriptedDriver('claude-code', {
      onTurn: () => ({ status: 'failed', error: 'rate limit or exit 1' }),
    });
    const hFail = await createExtractionHarness({ drivers: [failing] });
    try {
      const { room } = seedDiscussedRoom(hFail);
      const card = await hFail.requirementCards.createFromRoom(room.id, {});
      assert.equal(card.extraction?.mode, 'fallback');
      assert.equal(card.extraction?.reasonCode, 'cli_error');
      assert.match(card.extraction?.error ?? '', /rate limit or exit 1/);
      assert.deepEqual(card.agreedDecisions, []);
      assert.deepEqual(card.excludedScope, []);
    } finally {
      await hFail.cleanup();
    }

    // 4. No available engine (doctor reports all not_installed)
    const missing = makeScriptedDriver('claude-code', { installed: false });
    const hNone = await createExtractionHarness({ drivers: [missing] });
    try {
      const { room } = seedDiscussedRoom(hNone);
      const card = await hNone.requirementCards.createFromRoom(room.id, {});
      assert.equal(missing.requests.length, 0, '无可用引擎时不得启动 CLI');
      assert.equal(card.extraction?.mode, 'fallback');
      assert.equal(card.extraction?.reasonCode, 'no_engine');
      assert.deepEqual(card.agreedDecisions, []);
      assert.deepEqual(card.excludedScope, []);
    } finally {
      await hNone.cleanup();
    }
  });
});

describe('仿真 CLI 端到端 daemon 链路（圆桌发言 → 提炼需求卡 → 转交规划频道）', { timeout: 60_000 }, () => {
  it('使用 fake-claude 跑通完整 HTTP 链路并验证真实提取字段持久化与 handoff Markdown', async () => {
    const iso = makeIsolatedEnv('ad-req-e2e-', {
      AGENT_DELEGATE_EXTRACTION_TIMEOUT_MS: '15000',
    });
    // Mark fake claude-code as authenticated in the isolated HOME so Doctor selects claude-code.
    fs.mkdirSync(path.join(iso.home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(iso.home, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'fake-e2e-oauth-token',
          expiresAt: Date.now() + 86_400_000,
        },
      }),
      'utf8',
    );
    const repoDir = createTempGitRepo(iso.tmp, 'workspace-repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'validator.ts'), 'export const validate = () => true;\n', 'utf8');

    const scenarioFile = path.join(iso.tmp, 'fake-scenario.json');
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        'claude-code': {
          scenario: 'happy-chat',
          replyText: '我同意在 src/validator.ts 中使用 Zod 严格校验并保留确定性降级；本期明确不做 UI 视觉重绘。',
        },
      }),
      'utf8',
    );
    iso.env['FAKE_CLI_SCENARIO_FILE'] = scenarioFile;

    const handle = await startM5Daemon(iso);
    try {
      const wsRes = await m3Api<{ workspace: { id: string } }>(handle, 'POST', '/api/workspaces', {
        name: 'ReqCard E2E',
        repoPath: repoDir,
      });
      assert.equal(wsRes.status, 201);
      const workspaceId = wsRes.body.workspace.id;

      const aliceRes = await m3Api<{ agent: { id: string } }>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      assert.equal(aliceRes.status, 201);
      const bobRes = await m3Api<{ agent: { id: string } }>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Bob',
        adapterId: 'claude-code',
      });
      assert.equal(bobRes.status, 201);

      const roomRes = await m3Api<{ channel: Channel }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        {
          type: 'group',
          title: '需求卡提取评审',
          members: [
            { rosterAgentId: aliceRes.body.agent.id, roleInRoom: 'Architect' },
            { rosterAgentId: bobRes.body.agent.id, roleInRoom: 'Reviewer' },
          ],
        },
      );
      assert.equal(roomRes.status, 201);
      const roomId = roomRes.body.channel.id;

      const postRes = await m3Api(handle, 'POST', `/api/channels/${roomId}/messages`, {
        content: '@Alice 讨论一下 src/validator.ts 的结构化校验改造，本期不做 UI 重绘。',
      });
      assert.equal(postRes.status, 201);

      await waitFor(async () => {
        const list = await m3Api<{ messages: Message[] }>(handle, 'GET', `/api/channels/${roomId}/messages`);
        return list.body.messages.some((m) => m.senderType === 'agent' && m.senderAgentId === aliceRes.body.agent.id)
          ? list.body.messages
          : null;
      }, 20_000, 'Alice roundtable reply');

      // 切换场景文件以仿真真实 CLI 的结构化需求卡提取输出
      fs.writeFileSync(
        scenarioFile,
        JSON.stringify({
          'claude-code': {
            scenario: 'extract-requirement-card',
            replyText: JSON.stringify({
              title: '需求卡结构化提取修复',
              backgroundGoal: '通过只读 CLI 提取圆桌共识与范围边界并支持诚实降级',
              agreedDecisions: ['采用 Zod 严格校验', '保留确定性降级基线'],
              excludedScope: ['本期不做 UI 视觉重绘'],
              unresolved: ['是否补充更多引擎仿真用例'],
              relatedCodePaths: ['src/validator.ts', 'src/hallucinated.ts'],
            }),
          },
        }),
        'utf8',
      );

      const createCardRes = await m3Api<{ card: RequirementCard }>(
        handle,
        'POST',
        `/api/channels/${roomId}/requirement-cards`,
        {},
      );
      assert.equal(createCardRes.status, 201);
      const card = createCardRes.body.card;
      assert.equal(card.extraction?.mode, 'llm');
      assert.equal(card.extraction?.adapterId, 'claude-code');
      assert.equal(card.title, '需求卡结构化提取修复');
      assert.equal(card.backgroundGoal, '通过只读 CLI 提取圆桌共识与范围边界并支持诚实降级');
      assert.deepEqual(card.agreedDecisions, ['采用 Zod 严格校验', '保留确定性降级基线']);
      assert.deepEqual(card.excludedScope, ['本期不做 UI 视觉重绘']);
      assert.ok(card.unresolved.includes('是否补充更多引擎仿真用例'));
      assert.ok(card.relatedCodePaths.includes('src/validator.ts'));
      assert.ok(!card.relatedCodePaths.includes('src/hallucinated.ts'));

      const listCardsRes = await m3Api<{ cards: RequirementCard[] }>(
        handle,
        'GET',
        `/api/channels/${roomId}/requirement-cards?role=source`,
      );
      assert.equal(listCardsRes.status, 200);
      assert.equal(listCardsRes.body.cards.length, 1);
      assert.equal(listCardsRes.body.cards[0]!.extraction?.mode, 'llm');

      const handoffRes = await m3Api<{ card: RequirementCard; channel: Channel; message: Message }>(
        handle,
        'POST',
        `/api/requirement-cards/${card.id}/handoff`,
        {},
      );
      assert.equal(handoffRes.status, 200);
      assert.equal(handoffRes.body.card.status, 'handed_off');
      assert.equal(handoffRes.body.channel.type, 'planner');
      assert.match(handoffRes.body.message.content, /采用 Zod 严格校验/);
      assert.match(handoffRes.body.message.content, /本期不做 UI 视觉重绘/);
      assert.doesNotMatch(handoffRes.body.message.content, /本轮未能从对话中确定/);

      const targetRes = await m3Api<{ cards: RequirementCard[] }>(
        handle,
        'GET',
        `/api/channels/${handoffRes.body.channel.id}/requirement-cards?role=target`,
      );
      assert.equal(targetRes.status, 200);
      assert.equal(targetRes.body.cards.length, 1);
      assert.equal(targetRes.body.cards[0]!.id, card.id);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
