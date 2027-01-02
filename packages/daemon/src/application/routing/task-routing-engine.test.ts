import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ActiveRoutingGroupResponseSchema,
  ApplyCompiledRoutingResponseSchema,
  ApplyRecommendedTeamResponseSchema,
  DEFAULT_DRIVER_CAPABILITIES,
  type DoctorReport,
  type DriversModelsResponse,
  DryRunRoutingResponseSchema,
  ListRoutingGroupRevisionsResponseSchema,
  RollbackRoutingGroupResponseSchema,
  RoutingCompilationPreviewSchema,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { ensureStateDirectories, resolveStatePaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import { TaskTriageRouter } from './task-triage-router.js';
import { DaemonServer } from '../../transport/http/daemon-server.js';
import { createV4RoutingRoutes } from '../../transport/http/routing-routes.js';
import { RosterService } from '../workspaces/roster-service.js';
import {
  isOpenAiV1BaseUrl,
  normalizeMagpieOpenAiBaseUrl,
  resolveOpenAiChatCompletionsUrl,
  selectPreferredMagpieOpenAiBaseUrl,
} from '../../domain/routing/magpie-endpoint.js';
import { compileNaturalLanguageRouting } from './nl-rule-compiler.js';
import {
  detectAntigravityCompanion,
  handoffToAntigravityCompanion,
} from '../../adapters/host-probe/antigravity-companion.js';
import { RoutingGroupService } from './routing-group-service.js';
import { evaluateRoutingRules, matchPathGlob, resolveTargetRoleFromChain } from './rule-engine.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeDoctorReport(opts?: { readonly codexQuotaBlocked?: boolean }): DoctorReport {
  return {
    ok: true,
    scannedAt: '2026-12-24T00:00:00.000Z',
    host: {
      platform: process.platform,
      arch: process.arch,
      release: '10.0',
      nodeVersion: process.versions.node,
      isWsl: false,
    },
    supervisorBackend: 'process_group',
    sqliteWal: true,
    stateDir: '/tmp/fake-state',
    git: { installed: true, executablePath: '/usr/bin/git', version: '2.45.0' },
    adapters: (['claude-code', 'codex', 'opencode', 'pi'] as const).map((adapterId) => ({
      adapterId,
      installed: true,
      executablePath: `/usr/bin/${adapterId}`,
      version: '1.0.0',
      authStatus: 'authenticated' as const,
      availableModels:
        adapterId === 'codex'
          ? ['gpt-6.3-astra', 'gpt-5.3-codex']
          : adapterId === 'opencode'
            ? ['magpie/antigravity/gemini-2.5-pro']
            : adapterId === 'pi'
              ? ['magpie/blue/volcengine/deepseek-v4.1-flash']
              : ['claude-sonnet-4-5'],
      ...(adapterId === 'codex' && opts?.codexQuotaBlocked
        ? {
            quota: {
              adapterId: 'codex' as const,
              fetchedAt: '2026-12-24T00:00:00.000Z',
              primary: {
                usedPercent: 100,
                windowDurationMins: 10080,
                resetsAt: '2026-12-31T00:00:00.000Z',
              },
              secondary: null,
              blocked: true,
              blockedReason: '7d quota exhausted',
            },
          }
        : {}),
      capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
    })),
  };
}

function makeDriversModels(): DriversModelsResponse {
  return {
    probedAt: '2026-12-24T00:00:00.000Z',
    cached: false,
    engines: [
      {
        adapterId: 'codex',
        displayName: 'OpenAI Codex',
        executable: true,
        installed: true,
        executablePath: '/usr/bin/codex',
        version: '1.0.0',
        authStatus: 'authenticated',
        credentialSource: 'codex_auth',
        models: ['gpt-6.3-astra', 'gpt-5.3-codex'],
        defaultModel: 'gpt-6.3-astra',
        modelVariants: {},
        supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'ultra'],
        defaultEffort: 'xhigh',
        supportsManualModel: true,
        configSources: [],
        quota: null,
        probedAt: '2026-12-24T00:00:00.000Z',
        error: null,
      },
      {
        adapterId: 'opencode',
        displayName: 'OpenCode',
        executable: true,
        installed: true,
        executablePath: '/usr/bin/opencode',
        version: '1.0.0',
        authStatus: 'authenticated',
        credentialSource: 'opencode_auth',
        models: ['magpie/antigravity/gemini-2.5-pro'],
        defaultModel: 'magpie/antigravity/gemini-2.5-pro',
        modelVariants: {},
        supportedEfforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'high',
        supportsManualModel: true,
        configSources: [],
        quota: null,
        probedAt: '2026-12-24T00:00:00.000Z',
        error: null,
      },
      {
        adapterId: 'pi',
        displayName: 'Pi Coding Agent',
        executable: true,
        installed: true,
        executablePath: '/usr/bin/pi',
        version: '1.0.0',
        authStatus: 'authenticated',
        credentialSource: 'pi_auth',
        models: ['magpie/blue/volcengine/deepseek-v4.1-flash'],
        defaultModel: 'magpie/blue/volcengine/deepseek-v4.1-flash',
        modelVariants: {},
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        supportsManualModel: true,
        configSources: [],
        quota: null,
        probedAt: '2026-12-24T00:00:00.000Z',
        error: null,
      },
      {
        adapterId: 'claude-code',
        displayName: 'Claude Code',
        executable: true,
        installed: true,
        executablePath: '/usr/bin/claude',
        version: '1.0.0',
        authStatus: 'authenticated',
        credentialSource: 'claude_auth',
        models: ['claude-sonnet-4-5'],
        defaultModel: 'claude-sonnet-4-5',
        modelVariants: {},
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        supportsManualModel: true,
        configSources: [],
        quota: null,
        probedAt: '2026-12-24T00:00:00.000Z',
        error: null,
      },
    ],
    readonlyIntegrations: [
      {
        source: 'antigravity',
        displayName: 'Antigravity',
        executable: false,
        detected: true,
        configPath: null,
        configExists: true,
        dbPath: null,
        dbExists: true,
        binaryAvailable: true,
        executablePath: 'C:/Users/demo/AppData/Local/Programs/antigravity/Antigravity.exe',
        version: null,
        probedAt: '2026-12-24T00:00:00.000Z',
        error: null,
      },
    ],
    magpieCatalog: {
      detected: true,
      endpointUrl: 'http://127.0.0.1:28765/v1',
      models: [
        {
          id: 'antigravity/gemini-2.5-pro',
          displayName: 'Antigravity Gemini 2.5 Pro',
          provider: 'antigravity',
          isRoutingGroup: false,
          supportedEfforts: ['low', 'medium', 'high'],
          supportsVision: true,
        },
        {
          id: 'blue/volcengine/deepseek-v4.1-flash',
          displayName: 'DeepSeek V4.1 Flash',
          provider: 'volcengine',
          isRoutingGroup: false,
          supportedEfforts: ['low', 'medium', 'high'],
          supportsVision: false,
        },
      ],
      routingGroups: ['group/dynamic'],
      accounts: [{ provider: 'antigravity', accountCount: 1, healthy: true }],
      doubleRoutingHint: '检测到 Magpie 路由组（group/dynamic）',
    },
  };
}

describe('M2 TaskRoutingGroup Rule Engine, NL Compiler, Rate-Limit Fallback & Revision Rollback', () => {
  it('evaluates First-Match-Wins ordering, multi-condition AND chips, path globs, and rate-limit/quota fallback chains', () => {
    assert.equal(matchPathGlob('packages/web/src/App.tsx', '**/*.tsx'), true);
    assert.equal(matchPathGlob('packages/daemon/src/index.ts', '**/*.tsx'), false);
    assert.equal(matchPathGlob('README.md', '*.md'), true);

    const rules = [
      {
        id: 'r_disabled',
        enabled: false,
        priority: 1,
        name: 'Disabled Rule',
        conditions: [{ kind: 'keyword_or_slash' as const, patterns: ['/review'] }],
        targetRoleIds: ['role_a'],
        effortOverride: null,
        executionMode: 'direct_specialist' as const,
        verifyReviewerRoleId: null,
      },
      {
        id: 'r_and_strict',
        enabled: true,
        priority: 10,
        name: 'Frontend + Image',
        conditions: [
          { kind: 'path_glob' as const, globs: ['**/*.tsx'] },
          { kind: 'has_image' as const, value: true as const },
        ],
        targetRoleIds: ['role_fe', 'role_be'],
        effortOverride: 'high' as const,
        executionMode: 'direct_specialist' as const,
        verifyReviewerRoleId: 'role_cr',
      },
      {
        id: 'r_second',
        enabled: true,
        priority: 20,
        name: 'Any TSX',
        conditions: [{ kind: 'path_glob' as const, globs: ['**/*.tsx'] }],
        targetRoleIds: ['role_fallback_fe'],
        effortOverride: null,
        executionMode: 'direct_specialist' as const,
        verifyReviewerRoleId: null,
      },
    ];

    // Without image: AND rule #1 fails, falls through to rule #2
    const mNoImg = evaluateRoutingRules(rules, {
      prompt: 'Update packages/web/src/App.tsx',
      estimatedTokens: 12,
      hasImage: false,
      isSubtaskOrigin: false,
      candidatePaths: ['packages/web/src/App.tsx'],
      classification: null,
    });
    assert.equal(mNoImg?.rule.id, 'r_second');
    assert.equal(mNoImg?.ruleIndex, 2);

    // With image: First-Match-Wins picks rule #1
    const mWithImg = evaluateRoutingRules(rules, {
      prompt: 'Update packages/web/src/App.tsx',
      estimatedTokens: 12,
      hasImage: true,
      isSubtaskOrigin: false,
      candidatePaths: ['packages/web/src/App.tsx'],
      classification: null,
    });
    assert.equal(mWithImg?.rule.id, 'r_and_strict');
    assert.equal(mWithImg?.ruleIndex, 1);

    // Fallback chain skips rate-limited or quota-blocked primary and selects secondary
    const rosterById = new Map([
      [
        'role_gpt',
        {
          id: 'role_gpt',
          displayName: 'GPT 审核员',
          avatar: null,
          monogram: 'CR',
          domain: 'engineering' as const,
          canDelegate: false,
          specialtySummary: '审核',
          permissionMode: 'readonly_review' as const,
          executionTarget: 'headless_cli' as const,
          adapterId: 'codex' as const,
          model: 'gpt-6.3-astra',
          reasoningEffort: 'ultra' as const,
          personaPrompt: '',
          skillIds: [],
          mcpRefs: [],
          memoPath: null,
          defaultTrustMode: 'strict' as const,
          defaultStance: 'neutral' as const,
          isBuiltinPreset: false,
          enabled: true,
          createdAt: '2026-12-24T00:00:00.000Z',
          updatedAt: '2026-12-24T00:00:00.000Z',
        },
      ],
      [
        'role_backup',
        {
          id: 'role_backup',
          displayName: 'Claude 备选审核',
          avatar: null,
          monogram: 'AR',
          domain: 'engineering' as const,
          canDelegate: false,
          specialtySummary: '备选审核',
          permissionMode: 'readonly_review' as const,
          executionTarget: 'headless_cli' as const,
          adapterId: 'claude-code' as const,
          model: 'claude-sonnet-4-5',
          reasoningEffort: 'high' as const,
          personaPrompt: '',
          skillIds: [],
          mcpRefs: [],
          memoPath: null,
          defaultTrustMode: 'strict' as const,
          defaultStance: 'neutral' as const,
          isBuiltinPreset: false,
          enabled: true,
          createdAt: '2026-12-24T00:00:00.000Z',
          updatedAt: '2026-12-24T00:00:00.000Z',
        },
      ],
    ]);

    assert.equal(
      resolveTargetRoleFromChain(
        ['role_gpt'],
        rosterById,
        makeDoctorReport({ codexQuotaBlocked: true }),
      ),
      null,
    );
    assert.equal(
      resolveTargetRoleFromChain(['role_backup'], rosterById, null, new Set(['role_backup'])),
      null,
    );
    const rlFallback = resolveTargetRoleFromChain(
      ['role_gpt', 'role_backup'],
      rosterById,
      makeDoctorReport(),
      new Set(['role_gpt']),
    );
    assert.equal(rlFallback?.agent.id, 'role_backup');
    assert.equal(rlFallback?.usedFallbackFromRoleId, 'role_gpt');
    assert.match(rlFallback?.usedFallbackReason ?? '', /限流/);

    const quotaFallback = resolveTargetRoleFromChain(
      ['role_gpt', 'role_backup'],
      rosterById,
      makeDoctorReport({ codexQuotaBlocked: true }),
    );
    assert.equal(quotaFallback?.agent.id, 'role_backup');
    assert.equal(quotaFallback?.usedFallbackFromRoleId, 'role_gpt');
    assert.match(quotaFallback?.usedFallbackReason ?? '', /额度耗尽/);
  });

  it('compiles natural language routing instruction end-to-end via REST, creates missing roles, dry-runs all 4 scenarios, and rolls back revisions', async () => {
    const tmp = makeTempDir('ad-m2-routing-rest-');
    const statePaths = resolveStatePaths(path.join(tmp, 'state'));
    ensureStateDirectories(statePaths);
    const store = new SqliteStore({ dbPath: statePaths.dbPath });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const rosterService = new RosterService({
      localFs: nodeLocalFs,
      memoryFiles: memoryFilesAdapter,
      statePaths,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      eventBus,
    });
    const triageRouter = new TaskTriageRouter();
    const doctorReport = makeDoctorReport();
    const driversModels = makeDriversModels();

    const routingGroups = new RoutingGroupService({
      localFs: nodeLocalFs,
      routingGroupsRepo: store.repos.routingGroups,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      workspacesRepo: store.repos.workspaces,
      rosterService,
      triageRouter,
      eventBus,
      getDoctorReport: () => doctorReport,
      getDriversModels: async () => driversModels,
      userHomeDir: tmp,
    });

    const token = 'test-routing-token-123456';
    const server = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      daemonToken: token,
      eventBus,
      sqliteWal: true,
      supervisorBackend: 'process_group',
      statePaths,
    });
    for (const route of createV4RoutingRoutes({ routingGroups })) {
      server.registerRoute(route);
    }

    const addr = await server.start();
    const api = async (method: string, urlPath: string, body?: unknown) => {
      const res = await fetch(`${addr.baseUrl}${urlPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as unknown };
    };

    try {
      // Seed ONLY Main Planner initially to prove NL compiler auto-drafts GPT Reviewer, Antigravity FE, and Pi Quick roles
      const mp = rosterService.createAgent({
        displayName: '主规划器',
        monogram: 'MP',
        canDelegate: true,
        adapterId: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
      });

      // 1. Initial GET returns synthesized non-persisted preview
      const initialRes = await api('GET', '/api/routing-groups/active');
      assert.equal(initialRes.status, 200);
      const initial = ActiveRoutingGroupResponseSchema.parse(initialRes.body);
      assert.equal(initial.persisted, false);
      assert.equal(initial.group.mainPlannerRoleId, mp.id);

      // 2. Compile exact user NL instruction
      const nlInstruction =
        '方案设计、方案审核、代码审核等高难度任务交给 gpt 系列的模型执行，前端页面开发等交给 antigravity 执行，简单的任务开发可以交给 pi agent 中的普通大模型';
      const compileRes = await api('POST', '/api/routing-groups/compile-nl', {
        instruction: nlInstruction,
      });
      assert.equal(compileRes.status, 200);
      const preview = RoutingCompilationPreviewSchema.parse(compileRes.body);
      assert.equal(preview.proposedRolesToCreate.length, 3);
      assert.ok(
        preview.proposedRolesToCreate.some(
          (d) => d.permissionMode === 'readonly_review' && d.adapterId === 'codex',
        ),
      );
      assert.ok(
        preview.proposedRolesToCreate.some(
          (d) => /antigravity/i.test(d.model ?? '') || d.executionTarget === 'antigravity_ide',
        ),
      );
      assert.ok(preview.proposedRolesToCreate.some((d) => d.adapterId === 'pi'));
      assert.equal(preview.proposedRules.length, 4);

      // 3. Apply compiled preview atomically -> creates 3 specialist roles & saves revision #1
      const applyRes = await api('POST', '/api/routing-groups/apply-compiled', {
        summary: '自然语言一键建组',
        proposedName: '动态承接路由组',
        proposedNote: preview.proposedNote,
        proposedMainPlannerRoleId: preview.proposedMainPlannerRoleId,
        proposedCandidateRolePoolIds: preview.proposedCandidateRolePoolIds,
        proposedRolesToCreate: preview.proposedRolesToCreate,
        proposedRules: preview.proposedRules,
      });
      assert.equal(applyRes.status, 200);
      const applied = ApplyCompiledRoutingResponseSchema.parse(applyRes.body);
      assert.equal(applied.createdRoles.length, 3);
      assert.equal(applied.group.revision, 1);
      // Every tempKey must be remapped to real persisted RosterAgent IDs
      const realIds = new Set(rosterService.listAgents().map((a) => a.id));
      for (const r of applied.group.rules) {
        for (const tid of r.targetRoleIds) {
          assert.ok(realIds.has(tid), `targetRoleId ${tid} must exist in roster`);
        }
      }

      // 4. Dry-run all 4 real user task scenarios
      const drySimple = DryRunRoutingResponseSchema.parse(
        (
          await api('POST', '/api/routing-groups/dry-run', {
            prompt: '把 README 里的端口号示例改成 4310',
          })
        ).body,
      );
      assert.equal(drySimple.receipt.selectedAdapterId, 'pi');
      assert.equal(drySimple.receipt.executionMode, 'direct_specialist');
      assert.equal(drySimple.receipt.readOnly, false);

      const dryFrontend = DryRunRoutingResponseSchema.parse(
        (
          await api('POST', '/api/routing-groups/dry-run', {
            prompt: '重新设计设置页角色卡片的空状态与悬停交互',
          })
        ).body,
      );
      assert.match(dryFrontend.receipt.selectedModel ?? '', /antigravity/i);
      assert.equal(dryFrontend.receipt.executionMode, 'direct_specialist');
      assert.ok(
        dryFrontend.receipt.verifyReviewerRoleId !== null,
        'frontend write rule should attach GPT code reviewer',
      );

      const dryReview = DryRunRoutingResponseSchema.parse(
        (
          await api('POST', '/api/routing-groups/dry-run', {
            prompt: '全面审核这套并发队列锁机制是否存在竞态死锁风险',
          })
        ).body,
      );
      assert.equal(dryReview.receipt.selectedAdapterId, 'codex');
      assert.equal(dryReview.receipt.readOnly, true);
      assert.equal(dryReview.receipt.executionMode, 'direct_specialist');

      const dryCrossDomain = DryRunRoutingResponseSchema.parse(
        (
          await api('POST', '/api/routing-groups/dry-run', {
            prompt: '请完成跨模块前后端联调开发：新增数据库迁移并更新前端设置页面和服务端 API',
          })
        ).body,
      );
      assert.equal(dryCrossDomain.receipt.selectedRoleId, mp.id);
      assert.equal(dryCrossDomain.receipt.executionMode, 'planner_dag');
      assert.equal(dryCrossDomain.receipt.readOnly, true);

      // 5. Manual edit (revision #2) + Revision history + Rollback to revision #1 (creates revision #3)
      const putRes = await api('PUT', '/api/routing-groups/active', {
        name: '临时修改测试组',
        note: 'trimmed',
        mainPlannerRoleId: mp.id,
        candidateRolePoolIds: applied.group.candidateRolePoolIds,
        rules: applied.group.rules.slice(0, 1),
        summary: '临时缩减为 1 条规则',
      });
      assert.equal(putRes.status, 200);
      const rev2 = ActiveRoutingGroupResponseSchema.parse(putRes.body);
      assert.equal(rev2.group.revision, 2);
      assert.equal(rev2.group.rules.length, 1);

      const listRevRes = await api('GET', `/api/routing-groups/${applied.group.id}/revisions`);
      assert.equal(listRevRes.status, 200);
      const revisions = ListRoutingGroupRevisionsResponseSchema.parse(listRevRes.body).revisions;
      assert.equal(revisions.length, 2);
      assert.equal(revisions[0]?.revision, 2);
      assert.equal(revisions[1]?.revision, 1);

      const rbRes = await api('POST', `/api/routing-groups/${applied.group.id}/rollback`, {
        targetRevision: 1,
      });
      assert.equal(rbRes.status, 200);
      const rolled = RollbackRoutingGroupResponseSchema.parse(rbRes.body);
      assert.equal(rolled.group.revision, 3);
      assert.equal(rolled.group.name, '动态承接路由组');
      assert.equal(rolled.group.rules.length, 4);

      // 6. Apply recommended Chinese team endpoint
      const recRes = await api('POST', '/api/routing-groups/apply-recommended-team', {});
      assert.equal(recRes.status, 200);
      const rec = ApplyRecommendedTeamResponseSchema.parse(recRes.body);
      assert.equal(rec.roles.length, 6);
      assert.equal(rec.group.rules.length, 4);
      assert.ok(
        rec.roles.some((r) => r.monogram === 'CR' && r.permissionMode === 'readonly_review'),
      );
      assert.ok(
        rec.roles.some((r) => r.monogram === 'QK' && r.adapterId === 'pi' && !r.canDelegate),
      );

      // 6.5 Dry-run with unsaved draftGroup evaluates modified verifyReviewerRoleId without mutating persisted group
      const beforeDraftActive = ActiveRoutingGroupResponseSchema.parse(
        (await api('GET', '/api/routing-groups/active')).body,
      );
      const simpleRuleBefore = beforeDraftActive.group.rules.find((r) =>
        r.name.includes('简单任务'),
      );
      assert.ok(simpleRuleBefore !== undefined);
      assert.equal(simpleRuleBefore.verifyReviewerRoleId, null);
      const reviewerRole = rec.roles.find((r) => r.monogram === 'CR');
      assert.ok(reviewerRole !== undefined);

      const draftDryRes = await api('POST', '/api/routing-groups/dry-run', {
        prompt: '把 README 里的端口号示例改成 4310',
        draftGroup: {
          id: beforeDraftActive.group.id,
          name: beforeDraftActive.group.name,
          note: beforeDraftActive.group.note,
          mainPlannerRoleId: beforeDraftActive.group.mainPlannerRoleId,
          fallbackPlannerRoleIds: beforeDraftActive.group.fallbackPlannerRoleIds,
          classifierConfig: beforeDraftActive.group.classifierConfig,
          candidateRolePoolIds: beforeDraftActive.group.candidateRolePoolIds,
          rules: beforeDraftActive.group.rules.map((r) =>
            r.id === simpleRuleBefore.id ? { ...r, verifyReviewerRoleId: reviewerRole.id } : r,
          ),
        },
      });
      assert.equal(draftDryRes.status, 200);
      const draftDry = DryRunRoutingResponseSchema.parse(draftDryRes.body);
      assert.equal(draftDry.receipt.verifyReviewerRoleId, reviewerRole.id);
      assert.equal(draftDry.receipt.verifyReviewerRoleName, reviewerRole.displayName);

      const afterDraftActive = ActiveRoutingGroupResponseSchema.parse(
        (await api('GET', '/api/routing-groups/active')).body,
      );
      const simpleRuleAfter = afterDraftActive.group.rules.find(
        (r) => r.id === simpleRuleBefore.id,
      );
      assert.equal(
        simpleRuleAfter?.verifyReviewerRoleId,
        null,
        'dry-run with draftGroup must never mutate persisted routing group',
      );
      assert.equal(afterDraftActive.group.revision, beforeDraftActive.group.revision);

      // 7. Incremental disable-verify compilation preserves existing rules and clears verifyReviewerRoleId
      const disablePreview = await compileNaturalLanguageRouting({
        instruction: '关闭自动审核',
        currentGroup: rec.group,
        existingAgents: rosterService.listAgents(),
        doctorReport,
        driversModels,
      });
      assert.equal(disablePreview.proposedRules.length, rec.group.rules.length);
      assert.ok(disablePreview.proposedRules.every((r) => r.verifyReviewerRoleId === null));
    } finally {
      triageRouter.dispose();
      await server.stop();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects Antigravity companion binaries, sanitizes Windows bat args, and degrades gracefully when absent', async () => {
    const tmp = makeTempDir('ad-m2-agy-companion-');
    try {
      const emptyDetect = detectAntigravityCompanion({
        userHomeDir: tmp,
        env: { LOCALAPPDATA: path.join(tmp, 'local') },
        platform: 'win32',
      });
      assert.equal(emptyDetect.detected, false);

      const unavailable = await handoffToAntigravityCompanion({
        cwd: tmp,
        channelTitle: 'FE Redesign',
        roleDisplayName: '前端页面开发',
        prompt: 'Update layout',
        userHomeDir: tmp,
        env: { LOCALAPPDATA: path.join(tmp, 'local') },
        platform: 'win32',
      });
      assert.equal(unavailable.handedOff, false);
      assert.equal(unavailable.method, 'unavailable');

      const fakeApi = path.join(tmp, '.gemini', 'antigravity', 'bin', 'agentapi.bat');
      fs.mkdirSync(path.dirname(fakeApi), { recursive: true });
      fs.writeFileSync(fakeApi, '@echo off\n', 'utf8');

      const launched: Array<{ cmd: string; args: readonly string[] }> = [];
      const handedOff = await handoffToAntigravityCompanion({
        cwd: tmp,
        channelTitle: 'FE (Redesign)',
        roleDisplayName: '前端页面开发',
        prompt: 'Fix header & nav | > (safe)',
        userHomeDir: tmp,
        env: { LOCALAPPDATA: path.join(tmp, 'local') },
        platform: 'win32',
        launchProcess: async (cmd, args) => {
          launched.push({ cmd, args });
        },
      });
      assert.equal(handedOff.handedOff, true);
      assert.equal(handedOff.method, 'agentapi');
      assert.equal(launched.length, 1);
      assert.equal(launched[0]?.args[0], 'new-conversation');
      assert.equal(
        launched[0]?.args.includes('--prompt'),
        false,
        'agentapi new-conversation takes positional <prompt>, never --prompt',
      );
      assert.match(launched[0]?.args[1] ?? '', /^--title=/);
      assert.equal(/[&|<>^%!()]/.test(launched[0]?.args[1] ?? ''), false);
      assert.equal(/[&|<>^%!()]/.test(launched[0]?.args[2] ?? ''), false);
      assert.match(launched[0]?.args[2] ?? '', /Read task brief at /);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles adversarial L2 responses (malformed JSON, hallucinated matchedRuleId, timeout) and missing/deleted target roles gracefully', async () => {
    const baseGroup = {
      id: 'rg_adv',
      workspaceId: null,
      name: 'Adversarial Group',
      note: '',
      mainPlannerRoleId: 'deleted_planner',
      fallbackPlannerRoleIds: ['role_mp_backup'],
      classifierConfig: {
        mode: 'http_openai' as const,
        model: 'deepseek-v4.1-flash',
        confidenceThreshold: 0.45,
      },
      candidateRolePoolIds: ['deleted_primary', 'role_fe'],
      rules: [
        {
          id: 'rule_fe_intent',
          enabled: true,
          priority: 10,
          name: '前端页面开发',
          conditions: [
            { kind: 'category' as const, values: ['frontend' as const] },
            { kind: 'intent' as const, description: '页面布局、组件样式、交互重设计' },
          ],
          targetRoleIds: ['deleted_primary', 'role_fe'],
          effortOverride: 'high' as const,
          executionMode: 'direct_specialist' as const,
          verifyReviewerRoleId: 'deleted_reviewer',
        },
      ],
      revision: 1,
      updatedAt: '2026-12-24T00:00:00.000Z',
    };
    const agents = [
      {
        id: 'role_mp_backup',
        displayName: '备选规划器',
        avatar: null,
        monogram: 'MP',
        domain: 'engineering' as const,
        canDelegate: true,
        specialtySummary: '统筹',
        permissionMode: 'workspace_write' as const,
        executionTarget: 'headless_cli' as const,
        adapterId: 'codex' as const,
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh' as const,
        personaPrompt: '',
        skillIds: [],
        mcpRefs: [],
        memoPath: null,
        defaultTrustMode: 'sandbox_smart' as const,
        defaultStance: 'neutral' as const,
        isBuiltinPreset: false,
        enabled: true,
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
      {
        id: 'role_fe',
        displayName: '前端开发',
        avatar: null,
        monogram: 'FE',
        domain: 'engineering' as const,
        canDelegate: false,
        specialtySummary: '前端组件与样式',
        permissionMode: 'workspace_write' as const,
        executionTarget: 'headless_cli' as const,
        adapterId: 'opencode' as const,
        model: 'magpie/antigravity/gemini-2.5-pro',
        reasoningEffort: 'high' as const,
        personaPrompt: '',
        skillIds: [],
        mcpRefs: [],
        memoPath: null,
        defaultTrustMode: 'sandbox_smart' as const,
        defaultStance: 'neutral' as const,
        isBuiltinPreset: false,
        enabled: true,
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
    ];

    const planner = agents[0]!,
      worker = agents[1]!;
    const delegated = {
      ...baseGroup,
      mainPlannerRoleId: planner.id,
      classifierConfig: {
        ...baseGroup.classifierConfig,
        sources: agents.map((a) => ({ roleId: a.id, adapterId: a.adapterId, model: a.model })),
      },
      candidateRolePoolIds: [worker.id],
      rules: [
        {
          ...baseGroup.rules[0]!,
          id: 'team_plan',
          conditions: [{ kind: 'cross_domain' as const, value: true as const }],
          targetRoleIds: [planner.id],
          executionMode: 'planner_dag' as const,
        },
        {
          ...baseGroup.rules[0]!,
          id: 'team_review',
          conditions: [{ kind: 'category' as const, values: ['code_review' as const] }],
          targetRoleIds: [planner.id],
        },
      ],
    };
    const local = new TaskTriageRouter();
    const base = {
      workspaceId: null,
      routingGroup: delegated,
      rosterAgents: agents,
      doctorReport: null,
    };
    const test = await local.triage({ ...base, prompt: '补单元测试' });
    assert.equal(test.targetAgent.id, worker.id);
    assert.equal(test.verifyReviewerAgent?.id, planner.id);
    assert.equal(test.receipt.reviewState, 'pending');
    assert.equal(
      (await local.triage({ ...base, prompt: '查明原因，修好并补测试' })).executionMode,
      'planner_dag',
    );
    assert.equal((await local.triage({ ...base, prompt: '只排查，不改代码' })).readOnly, true);
    await assert.rejects(
      local.triage({
        ...base,
        prompt: '补单元测试',
        rosterAgents: [planner, { ...worker, model: 'another-source' }],
      }),
      { code: 'ROUTING_UNAVAILABLE' },
    );
    const guest = { ...worker, id: 'guest', model: 'guest-only' };
    const manual = await local.triage({
      ...base,
      rosterAgents: [...agents, guest],
      prompt: '修改文档',
      mentionedAgentIds: [guest.id],
    });
    assert.equal(manual.targetAgent.id, guest.id);
    assert.equal(manual.receipt.manualOverride, true);
    await assert.rejects(
      local.triage({
        ...base,
        rosterAgents: [...agents, guest],
        prompt: '补单元测试',
        rateLimitedRoleIds: new Set([worker.id]),
      }),
      { code: 'ROUTING_UNAVAILABLE' },
    );
    local.dispose();
    // 1. Hallucinated unknown matchedRuleId must NOT break intent-chip matching; missing primary/reviewer degrades gracefully
    const hallucinatingRouter = new TaskTriageRouter({
      l2Config: {
        endpointUrl: 'http://127.0.0.1:9999/v1/chat/completions',
        model: 'flash',
        timeoutMs: 200,
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    matchedRuleId: 'rule_hallucinated_999',
                    difficulty: 'medium',
                    category: 'frontend',
                    isCrossDomainMultiStep: false,
                    confidence: 0.92,
                    reason: 'L2 前端判定',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const d1 = await hallucinatingRouter.triage({
      workspaceId: null,
      prompt: '重新设计页面布局和组件样式',
      routingGroup: baseGroup,
      rosterAgents: agents,
      doctorReport: null,
    });
    assert.equal(d1.receipt.matchedRuleId, 'rule_fe_intent');
    assert.equal(d1.targetAgent.id, 'role_fe');
    assert.equal(d1.receipt.usedFallbackFromRoleId, 'deleted_primary');
    assert.equal(d1.verifyReviewerAgent, null);
    await assert.rejects(
      hallucinatingRouter.triage({
        workspaceId: null,
        prompt: '重新设计页面布局和组件样式',
        routingGroup: baseGroup,
        rosterAgents: agents,
        doctorReport: null,
        rateLimitedRoleIds: new Set(['role_fe']),
      }),
      { code: 'ROUTING_UNAVAILABLE' },
    );
    hallucinatingRouter.dispose();

    // 2. Malformed JSON falls back cleanly to L1 heuristic
    const malformedRouter = new TaskTriageRouter({
      l2Config: {
        endpointUrl: 'http://127.0.0.1:9999/v1/chat/completions',
        model: 'flash',
        timeoutMs: 200,
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: 'not valid json {{{' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const d2 = await malformedRouter.triage({
      workspaceId: null,
      prompt: '请完成跨模块前后端联调开发并修改数据库迁移',
      routingGroup: baseGroup,
      rosterAgents: agents,
      doctorReport: null,
    });
    assert.equal(
      d2.targetAgent.id,
      'role_mp_backup',
      'must fall back from deleted mainPlannerRoleId to fallbackPlannerRoleIds',
    );
    assert.equal(d2.executionMode, 'planner_dag');
    assert.equal(d2.readOnly, true);
    malformedRouter.dispose();

    // 3. Timeout aborts cleanly and falls back to L1
    const slowRouter = new TaskTriageRouter({
      l2Config: {
        endpointUrl: 'http://127.0.0.1:9999/v1/chat/completions',
        model: 'flash',
        timeoutMs: 30,
      },
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    const d3 = await slowRouter.triage({
      workspaceId: null,
      prompt: '优化前端页面组件样式',
      routingGroup: baseGroup,
      rosterAgents: agents,
      doctorReport: null,
    });
    assert.equal(d3.receipt.tier, 'L1');
    assert.equal(d3.targetAgent.id, 'role_fe');
    slowRouter.dispose();
  });

  it('rolls back drafted roles cleanly if RoutingGroupService.applyCompiled fails while saving the group', () => {
    const tmp = makeTempDir('ad-m2-apply-rollback-');
    const statePaths = resolveStatePaths(path.join(tmp, 'state'));
    ensureStateDirectories(statePaths);
    const store = new SqliteStore({ dbPath: statePaths.dbPath });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const rosterService = new RosterService({
      localFs: nodeLocalFs,
      memoryFiles: memoryFilesAdapter,
      statePaths,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      eventBus,
    });
    const triageRouter = new TaskTriageRouter();
    const failingRepo = {
      ...store.repos.routingGroups,
      findActive: store.repos.routingGroups.findActive.bind(store.repos.routingGroups),
      save: () => {
        throw new Error('simulated sqlite failure');
      },
    } as unknown as typeof store.repos.routingGroups;

    const svc = new RoutingGroupService({
      localFs: nodeLocalFs,
      routingGroupsRepo: failingRepo,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      workspacesRepo: store.repos.workspaces,
      rosterService,
      triageRouter,
      eventBus,
      getDoctorReport: () => null,
      getDriversModels: async () => null,
    });

    try {
      const mp = rosterService.createAgent({
        displayName: '主规划器',
        monogram: 'MP',
        canDelegate: true,
        adapterId: 'codex',
      });
      const countBefore = rosterService.listAgents().length;
      assert.throws(
        () =>
          svc.applyCompiled({
            workspaceId: null,
            proposedName: 'Atomic Rollback Test',
            proposedNote: '',
            proposedMainPlannerRoleId: mp.id,
            proposedCandidateRolePoolIds: ['draft_tmp_1'],
            proposedRolesToCreate: [
              {
                tempKey: 'draft_tmp_1',
                displayName: '临时角色',
                monogram: 'TM',
                specialtySummary: '测试',
                adapterId: 'pi',
                model: null,
                reasoningEffort: 'medium',
                permissionMode: 'workspace_write',
                executionTarget: 'headless_cli',
                personaPrompt: 'test',
                skillIds: [],
              },
            ],
            proposedRules: [],
          }),
        /simulated sqlite failure/,
      );
      assert.equal(
        rosterService.listAgents().length,
        countBefore,
        'Compensating rollback must delete newly created roles when routing group save fails',
      );
    } finally {
      triageRouter.dispose();
      void eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('normalizes /backend-api/codex to /v1/chat/completions and attaches Bearer magpie only for detected loopback Magpie endpoints without explicit apiKey', async () => {
    const baseAgents = [
      {
        id: 'role_mp',
        displayName: '主规划器',
        avatar: null,
        monogram: 'MP',
        domain: 'engineering' as const,
        canDelegate: true,
        specialtySummary: '统筹',
        permissionMode: 'workspace_write' as const,
        executionTarget: 'headless_cli' as const,
        adapterId: 'codex' as const,
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh' as const,
        personaPrompt: '',
        skillIds: [],
        mcpRefs: [],
        memoPath: null,
        defaultTrustMode: 'sandbox_smart' as const,
        defaultStance: 'neutral' as const,
        isBuiltinPreset: true,
        enabled: true,
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
      {
        id: 'role_fe',
        displayName: '前端页面开发',
        avatar: null,
        monogram: 'FE',
        domain: 'engineering' as const,
        canDelegate: false,
        specialtySummary: '前端开发',
        permissionMode: 'workspace_write' as const,
        executionTarget: 'headless_cli' as const,
        adapterId: 'opencode' as const,
        model: 'magpie/antigravity/gemini-2.5-pro',
        reasoningEffort: 'high' as const,
        personaPrompt: '',
        skillIds: [],
        mcpRefs: [],
        memoPath: null,
        defaultTrustMode: 'sandbox_smart' as const,
        defaultStance: 'neutral' as const,
        isBuiltinPreset: false,
        enabled: true,
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
    ];

    const makeGroup = (mode: 'auto_fast' | 'http_openai', model: string | null) => ({
      id: 'rg_l2_auth',
      workspaceId: null,
      name: 'L2 Auth Group',
      note: '',
      mainPlannerRoleId: 'role_mp',
      fallbackPlannerRoleIds: [],
      classifierConfig: {
        mode,
        model,
        confidenceThreshold: 0.45,
      },
      candidateRolePoolIds: ['role_fe'],
      rules: [
        {
          id: 'rule_fe',
          enabled: true,
          priority: 10,
          name: '前端页面开发',
          conditions: [{ kind: 'category' as const, values: ['frontend' as const] }],
          targetRoleIds: ['role_fe'],
          effortOverride: 'high' as const,
          executionMode: 'direct_specialist' as const,
          verifyReviewerRoleId: null,
        },
      ],
      revision: 1,
      updatedAt: '2026-12-24T00:00:00.000Z',
    });

    const l2OkResponse = () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  matchedRuleId: 'rule_fe',
                  difficulty: 'medium',
                  category: 'frontend',
                  isCrossDomainMultiStep: false,
                  confidence: 0.95,
                  reason: 'L2 Magpie 分诊成功',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    // 1. Auto-detected Magpie fast model (flash|mini|haiku) activates L2 out of the box when classifierConfig.model=null;
    //    stays non-networked when no Magpie fast model or endpoint is available
    let noFastCalls = 0;
    const noFastRouter = new TaskTriageRouter({
      fetchImpl: async () => {
        noFastCalls += 1;
        return l2OkResponse();
      },
    });
    const noFastDrivers: DriversModelsResponse = {
      ...makeDriversModels(),
      magpieCatalog: {
        ...makeDriversModels().magpieCatalog!,
        models: makeDriversModels().magpieCatalog!.models.filter(
          (m) => !/flash|mini|haiku/i.test(m.id),
        ),
      },
    };
    const dNoFast = await noFastRouter.triage({
      workspaceId: null,
      prompt: '优化前端按钮样式',
      routingGroup: makeGroup('auto_fast', null),
      rosterAgents: baseAgents,
      doctorReport: null,
      driversModels: noFastDrivers,
    });
    assert.equal(noFastCalls, 0);
    assert.equal(dNoFast.receipt.tier, 'L1');
    noFastRouter.dispose();

    const autoFastBodies: Array<{ model?: string }> = [];
    const autoFastRouter = new TaskTriageRouter({
      fetchImpl: async (_input, init) => {
        autoFastBodies.push(JSON.parse(String(init?.body ?? '{}')) as { model?: string });
        return l2OkResponse();
      },
    });
    const dAutoFast = await autoFastRouter.triage({
      workspaceId: null,
      prompt: '优化前端按钮样式',
      routingGroup: makeGroup('auto_fast', null),
      rosterAgents: baseAgents,
      doctorReport: null,
      driversModels: makeDriversModels(),
    });
    assert.equal(autoFastBodies.length, 1);
    assert.equal(autoFastBodies[0]?.model, 'blue/volcengine/deepseek-v4.1-flash');
    assert.equal(dAutoFast.receipt.tier, 'L2');
    autoFastRouter.dispose();

    // 2. Detected loopback Magpie with Codex /backend-api/codex path -> normalizes to /v1/chat/completions + Bearer magpie
    const capturedCalls: Array<{ url: string; auth: string | null }> = [];
    const loopbackRouter = new TaskTriageRouter({
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        capturedCalls.push({ url: String(input), auth: headers.get('authorization') });
        return l2OkResponse();
      },
    });
    const codexPathDrivers: DriversModelsResponse = {
      ...makeDriversModels(),
      magpieCatalog: {
        ...makeDriversModels().magpieCatalog!,
        endpointUrl: 'http://127.0.0.1:28765/backend-api/codex',
      },
    };
    const dLoopback = await loopbackRouter.triage({
      workspaceId: null,
      prompt: '优化前端按钮样式',
      routingGroup: makeGroup('http_openai', 'blue/volcengine/deepseek-v4.1-flash'),
      rosterAgents: baseAgents,
      doctorReport: null,
      driversModels: codexPathDrivers,
    });
    assert.equal(dLoopback.receipt.tier, 'L2');
    assert.equal(capturedCalls[0]?.url, 'http://127.0.0.1:28765/v1/chat/completions');
    assert.equal(capturedCalls[0]?.auth, 'Bearer magpie');

    // 3. localhost loopback with trailing slash also normalizes and attaches Bearer magpie
    const localhostDrivers: DriversModelsResponse = {
      ...makeDriversModels(),
      magpieCatalog: {
        ...makeDriversModels().magpieCatalog!,
        endpointUrl: 'http://localhost:28765/backend-api/codex/',
      },
    };
    await loopbackRouter.triage({
      workspaceId: null,
      prompt: '优化前端按钮样式',
      routingGroup: makeGroup('http_openai', 'blue/volcengine/deepseek-v4.1-flash'),
      rosterAgents: baseAgents,
      doctorReport: null,
      driversModels: localhostDrivers,
    });
    assert.equal(capturedCalls[1]?.url, 'http://localhost:28765/v1/chat/completions');
    assert.equal(capturedCalls[1]?.auth, 'Bearer magpie');

    // 4. Remote (non-loopback) Magpie without explicit apiKey normalizes URL but does NOT attach Bearer magpie
    const remoteDrivers: DriversModelsResponse = {
      ...makeDriversModels(),
      magpieCatalog: {
        ...makeDriversModels().magpieCatalog!,
        endpointUrl: 'https://magpie.example.com/backend-api/codex',
      },
    };
    await loopbackRouter.triage({
      workspaceId: null,
      prompt: '优化前端按钮样式',
      routingGroup: makeGroup('http_openai', 'blue/volcengine/deepseek-v4.1-flash'),
      rosterAgents: baseAgents,
      doctorReport: null,
      driversModels: remoteDrivers,
    });
    assert.equal(capturedCalls[2]?.url, 'https://magpie.example.com/v1/chat/completions');
    assert.equal(capturedCalls[2]?.auth, null);
    loopbackRouter.dispose();

    // 5. Explicit l2Config.apiKey wins & explicit l2Config.endpointUrl /backend-api/codex/chat/completions normalizes
    const explicitCalls: Array<{ url: string; auth: string | null }> = [];
    const explicitRouter = new TaskTriageRouter({
      l2Config: {
        endpointUrl: 'http://127.0.0.1:28765/backend-api/codex/chat/completions',
        apiKey: 'sk-explicit-key',
        model: 'flash',
      },
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        explicitCalls.push({ url: String(input), auth: headers.get('authorization') });
        return l2OkResponse();
      },
    });
    await explicitRouter.triage({
      workspaceId: null,
      prompt: '优化前端按钮样式',
      routingGroup: makeGroup('http_openai', 'flash'),
      rosterAgents: baseAgents,
      doctorReport: null,
      driversModels: codexPathDrivers,
    });
    assert.equal(explicitCalls[0]?.url, 'http://127.0.0.1:28765/v1/chat/completions');
    assert.equal(explicitCalls[0]?.auth, 'Bearer sk-explicit-key');
    explicitRouter.dispose();

    // 6. Non-Magpie loopback port without explicit apiKey must NOT receive Bearer magpie
    const nonMagpieCalls: Array<{ url: string; auth: string | null }> = [];
    const nonMagpieRouter = new TaskTriageRouter({
      l2Config: {
        endpointUrl: 'http://127.0.0.1:9999/v1/chat/completions',
        model: 'flash',
      },
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        nonMagpieCalls.push({ url: String(input), auth: headers.get('authorization') });
        return l2OkResponse();
      },
    });
    await nonMagpieRouter.triage({
      workspaceId: null,
      prompt: '优化前端按钮样式',
      routingGroup: makeGroup('http_openai', 'flash'),
      rosterAgents: baseAgents,
      doctorReport: null,
      driversModels: codexPathDrivers,
    });
    assert.equal(nonMagpieCalls[0]?.url, 'http://127.0.0.1:9999/v1/chat/completions');
    assert.equal(nonMagpieCalls[0]?.auth, null);
    nonMagpieRouter.dispose();

    // 7. tryLlmCompileNaturalLanguage normalizes /backend-api/codex and attaches Bearer magpie on loopback Magpie
    const nlCalls: Array<{ url: string; auth: string | null }> = [];
    const nlLlmPreview = (instruction: string) =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  instruction,
                  proposedName: 'LLM 编译组',
                  proposedNote: 'from llm',
                  proposedMainPlannerRoleId: 'role_mp',
                  proposedCandidateRolePoolIds: ['role_fe'],
                  proposedRolesToCreate: [],
                  proposedRules: makeGroup('http_openai', 'flash').rules,
                  diffSummary: ['LLM 编译规则 1 条'],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const compiledLoopback = await compileNaturalLanguageRouting({
      instruction: '前端任务交给前端开发',
      currentGroup: makeGroup('http_openai', 'flash'),
      existingAgents: baseAgents,
      doctorReport: null,
      driversModels: codexPathDrivers,
      httpEndpointUrl: 'http://127.0.0.1:28765/backend-api/codex/chat/completions',
      httpModel: 'flash',
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        nlCalls.push({ url: String(input), auth: headers.get('authorization') });
        return nlLlmPreview('前端任务交给前端开发');
      },
    });
    assert.equal(compiledLoopback.compilerTier, 'llm');
    assert.equal(nlCalls[0]?.url, 'http://127.0.0.1:28765/v1/chat/completions');
    assert.equal(nlCalls[0]?.auth, 'Bearer magpie');

    // Explicit httpApiKey wins in NL compiler
    await compileNaturalLanguageRouting({
      instruction: '前端任务交给前端开发',
      currentGroup: makeGroup('http_openai', 'flash'),
      existingAgents: baseAgents,
      doctorReport: null,
      driversModels: codexPathDrivers,
      httpEndpointUrl: 'http://127.0.0.1:28765/backend-api/codex',
      httpApiKey: 'sk-nl-key',
      httpModel: 'flash',
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        nlCalls.push({ url: String(input), auth: headers.get('authorization') });
        return nlLlmPreview('前端任务交给前端开发');
      },
    });
    assert.equal(nlCalls[1]?.url, 'http://127.0.0.1:28765/v1/chat/completions');
    assert.equal(nlCalls[1]?.auth, 'Bearer sk-nl-key');

    // Remote NL endpoint without apiKey does not leak Bearer magpie
    await compileNaturalLanguageRouting({
      instruction: '前端任务交给前端开发',
      currentGroup: makeGroup('http_openai', 'flash'),
      existingAgents: baseAgents,
      doctorReport: null,
      driversModels: remoteDrivers,
      httpEndpointUrl: 'https://magpie.example.com/backend-api/codex',
      httpModel: 'flash',
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        nlCalls.push({ url: String(input), auth: headers.get('authorization') });
        return nlLlmPreview('前端任务交给前端开发');
      },
    });
    assert.equal(nlCalls[2]?.url, 'https://magpie.example.com/v1/chat/completions');
    assert.equal(nlCalls[2]?.auth, null);

    // 8. RoutingGroupService.compileNaturalLanguage with http_openai + detected loopback Codex-path Magpie
    const tmp = makeTempDir('ad-m2-svc-nl-magpie-');
    const statePaths = resolveStatePaths(path.join(tmp, 'state'));
    ensureStateDirectories(statePaths);
    const store = new SqliteStore({ dbPath: statePaths.dbPath });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const rosterService = new RosterService({
      localFs: nodeLocalFs,
      memoryFiles: memoryFilesAdapter,
      statePaths,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      eventBus,
    });
    const svcTriageRouter = new TaskTriageRouter();
    const svcNlCalls: Array<{ url: string; auth: string | null }> = [];
    const svc = new RoutingGroupService({
      localFs: nodeLocalFs,
      routingGroupsRepo: store.repos.routingGroups,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      workspacesRepo: store.repos.workspaces,
      rosterService,
      triageRouter: svcTriageRouter,
      eventBus,
      getDoctorReport: () => null,
      getDriversModels: async () => codexPathDrivers,
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        svcNlCalls.push({ url: String(input), auth: headers.get('authorization') });
        return nlLlmPreview('前端任务交给前端开发');
      },
    });
    try {
      const mp = rosterService.createAgent({
        displayName: '主规划器',
        monogram: 'MP',
        canDelegate: true,
        adapterId: 'codex',
      });
      const fe = rosterService.createAgent({
        displayName: '前端页面开发',
        monogram: 'FE',
        canDelegate: false,
        adapterId: 'opencode',
      });
      svc.upsertGroup({
        name: 'HTTP OpenAI Magpie Group',
        note: '',
        mainPlannerRoleId: mp.id,
        fallbackPlannerRoleIds: [],
        classifierConfig: {
          mode: 'http_openai',
          model: 'blue/volcengine/deepseek-v4.1-flash',
          confidenceThreshold: 0.45,
        },
        candidateRolePoolIds: [fe.id],
        rules: [
          {
            id: 'rule_fe',
            enabled: true,
            priority: 10,
            name: '前端页面开发',
            conditions: [{ kind: 'category', values: ['frontend'] }],
            targetRoleIds: [fe.id],
            effortOverride: 'high',
            executionMode: 'direct_specialist',
            verifyReviewerRoleId: null,
          },
        ],
      });
      const svcPreview = await svc.compileNaturalLanguage({
        instruction: '前端任务交给前端开发',
      });
      assert.equal(svcPreview.compilerTier, 'llm');
      assert.equal(svcNlCalls.length, 1);
      assert.equal(svcNlCalls[0]?.url, 'http://127.0.0.1:28765/v1/chat/completions');
      assert.equal(svcNlCalls[0]?.auth, 'Bearer magpie');
    } finally {
      svcTriageRouter.dispose();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // 9. Edge-case URL normalization (/backend-api/codex/v1, /v1/responses, bare origin, explicit /v1 priority)
    assert.equal(
      normalizeMagpieOpenAiBaseUrl('http://127.0.0.1:28765/backend-api/codex/v1'),
      'http://127.0.0.1:28765/v1',
    );
    assert.equal(
      normalizeMagpieOpenAiBaseUrl('http://127.0.0.1:28765/backend-api/codex/v1/responses'),
      'http://127.0.0.1:28765/v1',
    );
    assert.equal(
      normalizeMagpieOpenAiBaseUrl('http://127.0.0.1:28765/v1/responses'),
      'http://127.0.0.1:28765/v1',
    );
    assert.equal(isOpenAiV1BaseUrl('http://127.0.0.1:28765/backend-api/codex/v1'), false);
    assert.equal(isOpenAiV1BaseUrl('http://127.0.0.1:28765/v1'), true);
    assert.equal(
      selectPreferredMagpieOpenAiBaseUrl({
        piBaseUrl: 'http://127.0.0.1:28765/backend-api/codex',
        opencodeBaseUrl: 'http://127.0.0.1:29002/v1',
        codexBaseUrl: 'http://127.0.0.1:28765/backend-api/codex',
      }),
      'http://127.0.0.1:29002/v1',
      'Explicit OpenCode /v1 must beat a Pi /backend-api/codex path before normalization',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:28765/backend-api/codex/v1'),
      'http://127.0.0.1:28765/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:28765/v1/responses', {
        treatAsBaseUrl: true,
      }),
      'http://127.0.0.1:28765/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:28765', { treatAsBaseUrl: true }),
      'http://127.0.0.1:28765/v1/chat/completions',
    );

    // 10. Whitespace-only classifierConfig.model must NOT trigger network calls
    let whitespaceCalls = 0;
    const wsRouter = new TaskTriageRouter({
      fetchImpl: async () => {
        whitespaceCalls += 1;
        return l2OkResponse();
      },
    });
    const dWhitespace = await wsRouter.triage({
      workspaceId: null,
      prompt: '优化前端按钮样式',
      routingGroup: makeGroup('http_openai', '   '),
      rosterAgents: baseAgents,
      doctorReport: null,
      driversModels: codexPathDrivers,
    });
    assert.equal(whitespaceCalls, 0);
    assert.equal(dWhitespace.receipt.tier, 'L1');
    wsRouter.dispose();

    // 11. Real local loopback HTTP server (real Node fetch) verifies /v1/chat/completions + Bearer magpie end-to-end
    const liveRequests: Array<{
      method: string | undefined;
      url: string | undefined;
      auth: string | undefined;
    }> = [];
    const liveServer = http.createServer((req, res) => {
      liveRequests.push({
        method: req.method,
        url: req.url,
        auth: req.headers['authorization'],
      });
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (
          req.url !== '/v1/chat/completions' ||
          req.headers['authorization'] !== 'Bearer magpie'
        ) {
          res.writeHead(req.url !== '/v1/chat/completions' ? 404 : 401, {
            'Content-Type': 'application/json',
          });
          res.end(JSON.stringify({ error: 'unexpected path or auth' }));
          return;
        }
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const isNlCompile = bodyText.includes('RoutingCompilationPreview');
        const content = isNlCompile
          ? JSON.stringify({
              instruction: '前端任务交给前端开发',
              proposedName: 'Live Loopback LLM 组',
              proposedNote: 'real loopback',
              proposedMainPlannerRoleId: 'role_mp',
              proposedCandidateRolePoolIds: ['role_fe'],
              proposedRolesToCreate: [],
              proposedRules: makeGroup('http_openai', 'flash').rules,
              diffSummary: ['实时回环验证规则 1 条'],
            })
          : JSON.stringify({
              matchedRuleId: 'rule_fe',
              difficulty: 'medium',
              category: 'frontend',
              isCrossDomainMultiStep: false,
              confidence: 0.94,
              reason: '实时回环 L2 分诊成功',
            });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });

    await new Promise<void>((resolve) => liveServer.listen(0, '127.0.0.1', () => resolve()));
    const liveAddr = liveServer.address();
    assert.ok(liveAddr !== null && typeof liveAddr === 'object');
    const livePort = liveAddr.port;
    const liveDrivers: DriversModelsResponse = {
      ...makeDriversModels(),
      magpieCatalog: {
        ...makeDriversModels().magpieCatalog!,
        endpointUrl: `http://127.0.0.1:${livePort}/backend-api/codex`,
      },
    };
    const liveRouter = new TaskTriageRouter();
    try {
      const dLive = await liveRouter.triage({
        workspaceId: null,
        prompt: '优化前端按钮样式',
        routingGroup: makeGroup('http_openai', 'blue/volcengine/deepseek-v4.1-flash'),
        rosterAgents: baseAgents,
        doctorReport: null,
        driversModels: liveDrivers,
      });
      assert.equal(dLive.receipt.tier, 'L2');

      const nlLive = await compileNaturalLanguageRouting({
        instruction: '前端任务交给前端开发',
        currentGroup: makeGroup('http_openai', 'blue/volcengine/deepseek-v4.1-flash'),
        existingAgents: baseAgents,
        doctorReport: null,
        driversModels: liveDrivers,
      });
      assert.equal(nlLive.compilerTier, 'llm');
      assert.equal(liveRequests.length, 2);
      for (const req of liveRequests) {
        assert.equal(req.method, 'POST');
        assert.equal(req.url, '/v1/chat/completions');
        assert.equal(req.auth, 'Bearer magpie');
      }
    } finally {
      liveRouter.dispose();
      await new Promise<void>((resolve) => liveServer.close(() => resolve()));
    }

    // 12. Default L2 timeout >= 2500ms (900ms succeeds) & review stays within the explicitly configured list
    const delayedRouter = new TaskTriageRouter({
      fetchImpl: async (_input, init) => {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 900);
          init?.signal?.addEventListener(
            'abort',
            () => (clearTimeout(t), reject(new Error('aborted'))),
            { once: true },
          );
        });
        return l2OkResponse();
      },
    });
    const feTpl = baseAgents[1]!;
    const primaryClaude = {
      ...feTpl,
      id: 'role_fe_claude',
      adapterId: 'claude-code' as const,
      model: 'claude-sonnet-4-5',
    };
    const sameFamilyRev = {
      ...feTpl,
      id: 'role_rev_oc_claude',
      adapterId: 'opencode' as const,
      model: 'magpie/anthropic/claude-opus-4-1',
      permissionMode: 'readonly_review' as const,
    };
    const crossFamilyRev = {
      ...feTpl,
      id: 'role_rev_codex',
      adapterId: 'codex' as const,
      model: 'gpt-5.3-codex',
      permissionMode: 'readonly_review' as const,
    };
    const baseGrp = makeGroup('auto_fast', null);
    const crossGrp = {
      ...baseGrp,
      mainPlannerRoleId: primaryClaude.id,
      candidateRolePoolIds: [primaryClaude.id],
      rules: [
        {
          ...baseGrp.rules[0]!,
          targetRoleIds: [primaryClaude.id],
          verifyReviewerRoleId: sameFamilyRev.id,
        },
      ],
    };
    try {
      const dCross = await delayedRouter.triage({
        workspaceId: null,
        prompt: '优化前端按钮样式',
        routingGroup: crossGrp,
        rosterAgents: [primaryClaude, sameFamilyRev, crossFamilyRev],
        doctorReport: null,
        driversModels: makeDriversModels(),
      });
      assert.equal(dCross.receipt.tier, 'L2');
      assert.equal(dCross.verifyReviewerAgent?.id, sameFamilyRev.id);

      const dFallback = await delayedRouter.triage({
        workspaceId: null,
        prompt: '优化前端按钮样式',
        routingGroup: crossGrp,
        rosterAgents: [primaryClaude, sameFamilyRev],
        doctorReport: null,
        driversModels: null,
      });
      assert.equal(dFallback.verifyReviewerAgent?.id, sameFamilyRev.id);

      // 13. A turn override does not authorize an unrelated reviewer
      const primaryCodex = {
        ...feTpl,
        id: 'role_fe_codex',
        adapterId: 'codex' as const,
        model: 'gpt-5',
      };
      const overrideGrp = {
        ...crossGrp,
        mainPlannerRoleId: primaryCodex.id,
        candidateRolePoolIds: [primaryCodex.id],
        rules: [{ ...crossGrp.rules[0]!, targetRoleIds: [primaryCodex.id] }],
      };
      const dOverride = await delayedRouter.triage({
        workspaceId: null,
        prompt: '优化前端按钮样式',
        routingGroup: overrideGrp,
        rosterAgents: [primaryCodex, sameFamilyRev, crossFamilyRev],
        doctorReport: null,
        driversModels: null,
        adapterOverride: 'claude-code',
      });
      assert.equal(dOverride.verifyReviewerAgent?.id, sameFamilyRev.id);
      const keepCodexGrp = {
        ...overrideGrp,
        rules: [{ ...overrideGrp.rules[0]!, verifyReviewerRoleId: crossFamilyRev.id }],
      };
      const dValidKeep = await delayedRouter.triage({
        workspaceId: null,
        prompt: '优化前端按钮样式',
        routingGroup: keepCodexGrp,
        rosterAgents: [primaryCodex, sameFamilyRev, crossFamilyRev],
        doctorReport: null,
        driversModels: null,
        adapterOverride: 'claude-code',
      });
      assert.equal(dValidKeep.verifyReviewerAgent?.id, crossFamilyRev.id);

      // BUG-06: read-only question containing "简单" routes to read-only solution_design (not writable quick_edit),
      // auto_fast invokes L2 even when classifierConfig.sources is present, and L2 failure records usedFallbackReason.
      const readOnlyDesigner = {
        ...feTpl,
        id: 'role_ro_design',
        displayName: '方案诊断',
        adapterId: 'codex' as const,
        model: 'gpt-5',
        permissionMode: 'readonly_review' as const,
      };
      const writableExec = {
        ...feTpl,
        id: 'role_wr_exec',
        displayName: '开发执行',
        adapterId: 'codex' as const,
        model: 'gpt-5-mini',
        permissionMode: 'workspace_write' as const,
      };
      const bug06Group = {
        ...makeGroup('auto_fast', null),
        mainPlannerRoleId: readOnlyDesigner.id,
        candidateRolePoolIds: [writableExec.id],
        classifierConfig: {
          mode: 'auto_fast' as const,
          model: null,
          confidenceThreshold: 0.45,
          sources: [
            {
              roleId: readOnlyDesigner.id,
              adapterId: readOnlyDesigner.adapterId,
              model: readOnlyDesigner.model,
            },
            {
              roleId: writableExec.id,
              adapterId: writableExec.adapterId,
              model: writableExec.model,
            },
          ],
        },
        rules: [
          {
            id: 'team_design',
            enabled: true,
            priority: 10,
            name: '方案设计与疑难定位',
            conditions: [{ kind: 'category' as const, values: ['solution_design' as const] }],
            targetRoleIds: [readOnlyDesigner.id],
            effortOverride: null,
            executionMode: 'direct_specialist' as const,
            verifyReviewerRoleId: null,
          },
          {
            id: 'team_execute',
            enabled: true,
            priority: 20,
            name: '开发与快修',
            conditions: [
              { kind: 'category' as const, values: ['quick_edit' as const, 'backend' as const] },
            ],
            targetRoleIds: [writableExec.id],
            effortOverride: null,
            executionMode: 'direct_specialist' as const,
            verifyReviewerRoleId: null,
          },
        ],
      };

      let l2Hits = 0;
      const failingL2Router = new TaskTriageRouter({
        l2Config: {
          endpointUrl: 'http://127.0.0.1:9999/v1/chat/completions',
          model: 'flash',
          timeoutMs: 80,
        },
        fetchImpl: async () => {
          l2Hits += 1;
          return new Response('upstream error', { status: 503 });
        },
      });
      try {
        const inquiryDecision = await failingL2Router.triage({
          workspaceId: null,
          prompt: '请简单介绍一下这个项目的整体架构和模块分层',
          routingGroup: bug06Group,
          rosterAgents: [readOnlyDesigner, writableExec],
          doctorReport: null,
          driversModels: makeDriversModels(),
        });
        assert.equal(inquiryDecision.readOnly, true);
        assert.equal(inquiryDecision.targetAgent.id, readOnlyDesigner.id);
        assert.equal(
          l2Hits >= 1,
          true,
          'auto_fast must attempt L2 even when sources is configured',
        );
        assert.ok(
          typeof inquiryDecision.receipt.usedFallbackReason === 'string' &&
            inquiryDecision.receipt.usedFallbackReason.includes('503'),
          `expected usedFallbackReason to capture HTTP 503 fallback, got ${String(inquiryDecision.receipt.usedFallbackReason)}`,
        );
      } finally {
        failingL2Router.dispose();
      }

      // Even if L2 misclassifies a read-only question as docs_ops/team_execute, readOnly invariant preserves readonly_review role
      const misclassifyingL2Router = new TaskTriageRouter({
        l2Config: {
          endpointUrl: 'http://127.0.0.1:9999/v1/chat/completions',
          model: 'flash',
          timeoutMs: 200,
        },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      matchedRuleId: 'team_execute',
                      difficulty: 'simple',
                      category: 'docs_ops',
                      isCrossDomainMultiStep: false,
                      confidence: 0.9,
                      reason: 'brief intro classified as docs_ops',
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      });
      try {
        const guardedDecision = await misclassifyingL2Router.triage({
          workspaceId: null,
          prompt: '请简单介绍一下这个项目的整体架构和模块分层',
          routingGroup: bug06Group,
          rosterAgents: [readOnlyDesigner, writableExec],
          doctorReport: null,
          driversModels: makeDriversModels(),
        });
        assert.equal(guardedDecision.readOnly, true);
        assert.equal(guardedDecision.targetAgent.id, readOnlyDesigner.id);
        assert.equal(guardedDecision.receipt.tier, 'L2');
      } finally {
        misclassifyingL2Router.dispose();
      }
    } finally {
      delayedRouter.dispose();
    }
  });
});
