import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ASSET_TARGET_CLI_IDS,
  AbsorbExternalAssetRequestSchema,
  AbsorbExternalAssetResponseSchema,
  AssetBackupEntrySchema,
  AssetConflictDetailSchema,
  AssetsOverviewResponseSchema,
  ContextDeliveryReceiptSchema,
  CreateMcpAssetRequestSchema,
  CreateMemoryAssetRequestSchema,
  CreateScenarioRequestSchema,
  DeleteMcpAssetResponseSchema,
  DeleteMemoryAssetResponseSchema,
  DeleteScenarioResponseSchema,
  DriverRunDetailResponseSchema,
  DriverRunReceiptResponseSchema,
  ListAssetBackupsResponseSchema,
  ListMcpAssetsResponseSchema,
  ListMemoryAssetsQuerySchema,
  ListMemoryAssetsResponseSchema,
  McpAssetResponseSchema,
  McpHubQuerySchema,
  McpHubServerRuntimeStatusSchema,
  McpHubToolModeSchema,
  MemoryAssetResponseSchema,
  MemoryGuardrailWarningSchema,
  PreviewMcpSyncRequestSchema,
  PreviewMcpSyncResponseSchema,
  PromoteSkillRequestSchema,
  PromoteSkillResponseSchema,
  ReceiptSummaryCountsSchema,
  ResolveConflictRequestSchema,
  RollbackBackupRequestSchema,
  RollbackBackupResponseSchema,
  ScenarioMcpMountSchema,
  ScenarioProfileSchema,
  ScenarioResponseSchema,
  ScenarioValidationLimits,
  SkillDefaultSyncRuleSchema,
  SkillMatrixRowSchema,
  SkillsMatrixResponseSchema,
  SkillToolMatrixCellSchema,
  SyncAssetResultResponseSchema,
  SyncMcpTargetsRequestSchema,
  SyncMemoryTargetsRequestSchema,
  SyncOperationResultItemSchema,
  SyncSkillTargetsRequestSchema,
  UnifiedAssetSyncRequestSchema,
  UpdateMcpAssetRequestSchema,
  UpdateMemoryAssetRequestSchema,
  UpdateScenarioRequestSchema,
  UpdateToolSyncSettingsRequestSchema,
  UpdateToolSyncSettingsResponseSchema,
  WithdrawSkillTargetsRequestSchema,
  WithdrawSkillTargetsResponseSchema,
} from '../index.js';

const NOW = '2026-12-06T09:00:00.000Z';

describe('M5 Domain & API Contracts (v4-assets, scenarios, receipts, driver-runs)', () => {
  it('reuses 6-CLI AssetTargetCliIdSchema across all Asset Sync, Backup, Conflict & Guardrail schemas', () => {
    assert.deepEqual(ASSET_TARGET_CLI_IDS, [
      'claude-code',
      'codex',
      'opencode',
      'pi',
      'cursor',
      'antigravity',
    ]);

    for (const cli of ASSET_TARGET_CLI_IDS) {
      const cell = SkillToolMatrixCellSchema.parse({
        targetCli: cli,
        targetPath: `/home/user/.${cli}/skills/tdd`,
        syncMode: 'auto_copy',
        status: 'synced',
        lastSyncedSha256: 'abc123',
        lastSyncedAt: NOW,
        errorMessage: null,
      });
      assert.equal(cell.targetCli, cli);
      assert.deepEqual(cell.sanitizedFields, []);

      const backup = AssetBackupEntrySchema.parse({
        backupId: '20261206090000_abcd1234',
        createdAt: NOW,
        reason: 'skill_sync',
        assetKind: 'skill',
        assetId: 'skill_tdd',
        targetCli: cli,
        targetPath: `/home/user/.${cli}/skills/tdd`,
        storageKind: 'directory_tree',
        originalExisted: true,
        originalSha256: 'deadbeef',
        fileChecksums: { 'SKILL.md': 'deadbeef' },
        summary: 'Synced tdd skill',
      });
      assert.equal(backup.targetCli, cli);

      const conflict = AssetConflictDetailSchema.parse({
        assetKind: 'memory_block',
        assetId: 'mem_1',
        assetName: 'repo-rules',
        targetCli: cli,
        targetPath: '/repo/AGENTS.md',
        localContent: '# Local',
        localSha256: 'sha_local',
        externalContent: '# External',
        externalSha256: 'sha_ext',
        lastSyncedSha256: 'sha_prev',
      });
      assert.equal(conflict.targetCli, cli);

      const warning = MemoryGuardrailWarningSchema.parse({
        targetCli: cli,
        code: 'CODEX_32KIB_LIMIT',
        severity: 'warning',
        actualValue: 40000,
        thresholdValue: 32768,
        message: 'Exceeds 32 KiB limit',
      });
      assert.equal(warning.targetCli, cli);
    }

    const row = SkillMatrixRowSchema.parse({
      skillId: 'skill_tdd',
      name: 'tdd',
      description: 'Test-driven workflow',
      sourceSha256: 'sha1',
      frontmatterFields: ['name', 'description', 'allowed-tools'],
      cells: [
        {
          targetCli: 'cursor',
          targetPath: '/home/user/.cursor/skills/tdd',
          syncMode: 'auto_copy',
          status: 'unlinked',
          sanitizedFields: ['allowed-tools'],
          lastSyncedSha256: null,
          lastSyncedAt: null,
          errorMessage: null,
        },
      ],
    });
    assert.equal(row.cells[0]?.targetCli, 'cursor');

    const defaultRule = SkillDefaultSyncRuleSchema.parse({
      targetCli: 'antigravity',
      autoSyncSkills: true,
      autoSyncMcp: false,
      autoSyncMemory: true,
      updatedAt: NOW,
    });
    assert.equal(defaultRule.targetCli, 'antigravity');
  });

  it('validates ScenarioMcpMount allowedToolsMode, ScenarioValidationLimits & Scenario CRUD/Promote contracts', () => {
    assert.deepEqual(ScenarioValidationLimits, {
      MAX_MEMORY_BLOCK_IDS: 32,
      MAX_MCP_MOUNTS: 24,
      MAX_ROLE_SKILL_GRANTS: 32,
    });

    const mountLegacy = ScenarioMcpMountSchema.parse({
      mcpServerId: 'mcp_1',
      name: 'github',
    });
    assert.deepEqual(mountLegacy.enabledTools, []);
    assert.equal(mountLegacy.allowedToolsMode, undefined);

    const mountAllowlist = ScenarioMcpMountSchema.parse({
      mcpServerId: 'mcp_1',
      name: 'github',
      enabledTools: [],
      allowedToolsMode: 'allowlist',
    });
    assert.equal(mountAllowlist.allowedToolsMode, 'allowlist');
    assert.deepEqual(mountAllowlist.enabledTools, []);

    assert.equal(
      ScenarioMcpMountSchema.safeParse({
        mcpServerId: 'mcp_1',
        name: 'github',
        enabledTools: null,
      }).success,
      false,
    );

    const createReq = CreateScenarioRequestSchema.parse({
      name: 'PR Security Audit',
      preferredDomain: 'engineering',
      defaultRoleId: 'preset_reviewer',
      memoryBlockIds: ['mem_1'],
      mcpMounts: [mountAllowlist],
      roleSkillGrants: [{ roleId: 'ALL', skillIds: ['skill_review'] }],
      isolationMode: 'worktree',
      autoApprovePlans: false,
    });
    assert.equal(createReq.name, 'PR Security Audit');

    assert.equal(
      CreateScenarioRequestSchema.safeParse({
        name: 'Too many memory blocks',
        memoryBlockIds: Array.from({ length: 33 }, (_, i) => `mem_${i}`),
      }).success,
      false,
    );
    assert.equal(
      ScenarioProfileSchema.safeParse({
        id: 'scen_over',
        name: 'Over',
        workspaceId: null,
        preferredDomain: null,
        defaultRoleId: null,
        mcpMounts: Array.from({ length: 25 }, (_, i) => ({
          mcpServerId: `mcp_${i}`,
          name: `srv_${i}`,
        })),
        modelOverride: null,
        effortOverride: null,
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
      false,
    );

    assert.equal(UpdateScenarioRequestSchema.safeParse({}).success, false);
    assert.equal(UpdateScenarioRequestSchema.safeParse({ isBuiltin: false }).success, false);
    assert.equal(UpdateScenarioRequestSchema.safeParse({ id: 'scen_new', name: 'X' }).success, false);
    assert.equal(UpdateScenarioRequestSchema.parse({ name: 'Renamed' }).name, 'Renamed');

    const scenario = ScenarioProfileSchema.parse({
      id: 'scen_1',
      name: 'PR Security Audit',
      workspaceId: null,
      preferredDomain: 'engineering',
      defaultRoleId: 'preset_reviewer',
      memoryBlockIds: ['mem_1'],
      mcpMounts: [mountAllowlist],
      roleSkillGrants: [{ roleId: 'ALL', skillIds: ['skill_review'] }],
      isolationMode: 'worktree',
      modelOverride: null,
      effortOverride: null,
      autoApprovePlans: false,
      isBuiltin: false,
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(ScenarioResponseSchema.parse({ scenario }).scenario.id, 'scen_1');
    assert.equal(DeleteScenarioResponseSchema.parse({ deletedId: 'scen_1' }).deletedId, 'scen_1');

    const promoteReq = PromoteSkillRequestSchema.parse({
      roleId: 'preset_reviewer',
      skillId: 'skill_review',
    });
    assert.equal(promoteReq.alsoAddToScenario, true);

    const promoteResp = PromoteSkillResponseSchema.parse({
      role: {
        id: 'preset_reviewer',
        displayName: 'Reviewer',
        avatar: null,
        adapterId: 'claude-code',
        model: null,
        memoPath: null,
        skillIds: ['skill_review'],
        createdAt: NOW,
        updatedAt: NOW,
      },
      scenario,
    });
    assert.equal(promoteResp.scenario?.id, 'scen_1');
  });

  it('validates ContextDeliveryReceipt extensions, ReceiptSummaryCountsSchema & DriverRunReceiptResponseSchema', () => {
    const counts = ReceiptSummaryCountsSchema.parse({
      memoryCount: 2,
      memoryBytes: 1024,
      skillsMounted: 3,
      skillsVerified: 1,
      mcpsMounted: 2,
      mcpsVerified: 1,
    });
    assert.equal(counts.memoryBytes, 1024);

    const receiptBase = {
      runId: 'run_1',
      workspaceId: 'ws_1',
      channelId: 'ch_1',
      roleId: 'preset_reviewer',
      adapterId: 'pi' as const,
      model: null,
      effort: null,
      isolationMode: 'local' as const,
      overlayDir: '/state/sessions/s1',
      claudeConfigDir: null,
      scenarioProfileId: 'scen_1',
      memoryBlocks: [],
      skills: [],
      mcps: [],
      worktreePath: null,
      snapshotId: null,
      generatedAt: NOW,
      updatedAt: NOW,
    };

    // Backward compatible without warnings/summary
    const legacyParsed = ContextDeliveryReceiptSchema.parse(receiptBase);
    assert.equal(legacyParsed.warnings, undefined);

    // With warnings & summary
    const enrichedParsed = ContextDeliveryReceiptSchema.parse({
      ...receiptBase,
      warnings: ['Pi 引擎不支持 MCP 协议，已跳过 Hub MCP 挂载（memory 与 skills 已正常注入）。'],
      summary: counts,
    });
    assert.equal(enrichedParsed.warnings?.length, 1);
    assert.equal(enrichedParsed.summary?.mcpsMounted, 2);

    const runDetail = DriverRunDetailResponseSchema.parse({
      runId: 'run_1',
      sessionId: 'ses_1',
      adapterId: 'pi',
      status: 'completed',
      nativeSessionId: null,
      processRunId: 'prun_1',
      logPath: '/state/logs/prun_1/agent.jsonl',
      stderrPath: null,
      events: [],
      startedAt: NOW,
      finishedAt: NOW,
      error: null,
      contextReceipt: enrichedParsed,
    });
    assert.equal(runDetail.contextReceipt?.adapterId, 'pi');

    const runReceipt = DriverRunReceiptResponseSchema.parse({
      runId: 'run_1',
      processRunId: 'prun_1',
      receipt: enrichedParsed,
    });
    assert.equal(runReceipt.receipt?.runId, 'run_1');
  });

  it('enforces CreateMcpAssetRequest & UpdateMcpAssetRequest security rules while permitting --flag=value & ?k=v', () => {
    const validStdio = CreateMcpAssetRequestSchema.parse({
      name: 'playwright-local',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest', '--port=8080', '--transport=stdio', '--header=Authorization:Bearer ${PW_TOKEN}'],
      envKeys: ['PW_TOKEN', 'DEMO_API_KEY_2'],
      lifecycle: 'session_scoped',
      scope: 'global',
    });
    assert.equal(validStdio.transport, 'stdio');
    assert.equal(validStdio.url, null);
    assert.equal(validStdio.bearerTokenEnvVar, null);

    const validHttp = CreateMcpAssetRequestSchema.parse({
      name: 'remote-hub',
      transport: 'streamable_http',
      url: 'https://mcp.example.com/v1/mcp?tools=on_demand&version=2',
      bearerTokenEnvVar: 'REMOTE_MCP_TOKEN',
    });
    assert.equal(validHttp.transport, 'streamable_http');
    assert.equal(validHttp.command, null);

    // Reject missing required transport fields, bad env keys, control chars, bad URLs, and literal secrets
    for (const badPayload of [
      { name: 'missing-cmd', transport: 'stdio' },
      { name: 'missing-url', transport: 'streamable_http' },
      { name: 'bad-env', transport: 'stdio', command: 'npx', envKeys: ['bad-key'] },
      { name: 'bad-env-num', transport: 'stdio', command: 'npx', envKeys: ['1ABC'] },
      {
        name: 'bad-bearer-var',
        transport: 'streamable_http',
        url: 'https://mcp.example.com/mcp',
        bearerTokenEnvVar: 'sk-123456',
      },
      { name: 'nul-cmd', transport: 'stdio', command: 'npx\x00evil' },
      { name: 'ctrl-arg', transport: 'stdio', command: 'npx', args: ['--foo\nbar'] },
      { name: 'del-arg', transport: 'stdio', command: 'npx', args: ['arg\x7f'] },
      { name: 'ftp-url', transport: 'streamable_http', url: 'ftp://mcp.example.com/mcp' },
      { name: 'js-url', transport: 'streamable_http', url: 'javascript:alert(1)' },
      { name: 'not-url', transport: 'streamable_http', url: 'not a url' },
      {
        name: 'secret-openai',
        transport: 'stdio',
        command: 'node',
        args: ['--api-key=sk-1234567890abcdef1234'],
      },
      {
        name: 'secret-openai-proj',
        transport: 'stdio',
        command: 'node',
        args: ['sk-proj-1234567890abcdef1234'],
      },
      {
        name: 'secret-ghp',
        transport: 'stdio',
        command: 'node',
        args: ['ghp_1234567890abcdefghij1234'],
      },
      {
        name: 'secret-google',
        transport: 'stdio',
        command: 'node',
        args: ['AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGt'],
      },
      {
        name: 'secret-bearer',
        transport: 'stdio',
        command: 'node',
        args: ['--header=Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abc'],
      },
    ]) {
      assert.equal(
        CreateMcpAssetRequestSchema.safeParse(badPayload).success,
        false,
        `Expected CreateMcpAssetRequestSchema to reject: ${JSON.stringify(badPayload)}`,
      );
    }

    assert.equal(UpdateMcpAssetRequestSchema.safeParse({}).success, false);
    assert.equal(
      UpdateMcpAssetRequestSchema.safeParse({ transport: 'stdio', command: null }).success,
      false,
    );
    assert.equal(
      UpdateMcpAssetRequestSchema.safeParse({ args: ['ghp_1234567890abcdefghij1234'] }).success,
      false,
    );
    assert.equal(
      UpdateMcpAssetRequestSchema.parse({ args: ['--port=9090'] }).args?.[0],
      '--port=9090',
    );
  });

  it('validates Overview, Sync, Memory, Absorb, Conflict, Backup & McpHubQuery DTOs', () => {
    const syncSkill = UnifiedAssetSyncRequestSchema.parse({
      assetKind: 'skill',
      targetClis: ['claude-code', 'cursor', 'antigravity'],
      mode: 'auto_copy',
    });
    assert.equal(syncSkill.assetKind, 'skill');

    const syncMcp = UnifiedAssetSyncRequestSchema.parse({
      assetKind: 'mcp_server',
      serverIds: ['mcp_1'],
      targetClis: ['codex', 'opencode'],
      forceOverwrite: true,
    });
    assert.equal(syncMcp.assetKind, 'mcp_server');

    const syncMem = UnifiedAssetSyncRequestSchema.parse({
      assetKind: 'memory_block',
      targetClis: ['claude-code'],
      injectAgentsBridge: true,
      bridgeTargetDir: '/repo',
    });
    assert.equal(syncMem.assetKind, 'memory_block');

    assert.equal(SyncSkillTargetsRequestSchema.safeParse({ targetClis: [] }).success, false);
    assert.equal(SyncMcpTargetsRequestSchema.safeParse({ targetClis: [] }).success, false);
    assert.equal(SyncMemoryTargetsRequestSchema.safeParse({ targetClis: [] }).success, false);

    assert.equal(UpdateToolSyncSettingsRequestSchema.safeParse({ targetCli: 'codex' }).success, false);
    assert.equal(
      UpdateToolSyncSettingsRequestSchema.parse({ targetCli: 'cursor', autoSyncSkills: true })
        .autoSyncSkills,
      true,
    );

    const syncResult = SyncAssetResultResponseSchema.parse({
      results: [
        SyncOperationResultItemSchema.parse({
          assetKind: 'memory_block',
          assetId: 'mem_1',
          targetCli: 'codex',
          targetPath: '/repo/AGENTS.md',
          status: 'synced',
          backupId: '20261206090000_abcd1234',
          errorMessage: null,
          warnings: [],
        }),
      ],
      conflicts: [],
    });
    assert.equal(syncResult.results.length, 1);

    assert.equal(ListMemoryAssetsQuerySchema.parse({ scope: 'role', targetId: 'r1' }).scope, 'role');
    const memReq = CreateMemoryAssetRequestSchema.parse({
      name: 'coding-rules',
      title: 'Coding Rules',
      scope: 'global',
      contentMd: '# Rules\nKeep modules clean.',
    });
    assert.equal(memReq.priority, 100);
    assert.equal(UpdateMemoryAssetRequestSchema.safeParse({}).success, false);

    assert.equal(
      ResolveConflictRequestSchema.safeParse({
        assetKind: 'memory_block',
        assetId: 'mem_1',
        targetCli: 'codex',
        resolution: 'manual_merge',
      }).success,
      false,
    );
    assert.equal(
      ResolveConflictRequestSchema.parse({
        assetKind: 'memory_block',
        assetId: 'mem_1',
        targetCli: 'codex',
        resolution: 'manual_merge',
        mergedContent: '# Merged',
      }).resolution,
      'manual_merge',
    );

    assert.equal(
      AbsorbExternalAssetRequestSchema.parse({
        assetKind: 'mcp_server',
        targetCli: 'opencode',
      }).targetCli,
      'opencode',
    );
    assert.equal(
      AbsorbExternalAssetResponseSchema.parse({
        absorbedCount: 2,
        assetKind: 'mcp_server',
        updatedIds: ['mcp_1', 'mcp_2'],
        backupId: null,
      }).absorbedCount,
      2,
    );

    assert.equal(RollbackBackupRequestSchema.parse({}).backupId, undefined);
    assert.equal(
      RollbackBackupResponseSchema.parse({
        backupId: 'b1',
        restoredPath: '/home/user/.codex/config.toml',
        restoredSha256: 'sha1',
        removedIfNew: false,
      }).removedIfNew,
      false,
    );

    assert.equal(McpHubToolModeSchema.parse('on_demand'), 'on_demand');
    assert.deepEqual(McpHubQuerySchema.parse({}), { tools: 'eager' });
    assert.deepEqual(McpHubQuerySchema.parse({ tools: 'on_demand', scenarioId: 'scen_1' }), {
      tools: 'on_demand',
      scenarioId: 'scen_1',
    });

    const serverStatus = McpHubServerRuntimeStatusSchema.parse({
      serverId: 'mcp_1',
      name: 'github',
      state: 'running',
      activeInstances: 1,
      lastUsedAt: NOW,
      lastError: null,
    });
    const mcpList = ListMcpAssetsResponseSchema.parse({
      servers: [],
      statuses: [serverStatus],
      syncRecords: [],
    });
    const memoryList = ListMemoryAssetsResponseSchema.parse({
      blocks: [],
      syncRecords: [],
      warnings: [],
    });
    const skillsMatrix = SkillsMatrixResponseSchema.parse({
      rows: [],
      settings: [],
      guardrails: [],
    });
    const overview = AssetsOverviewResponseSchema.parse({
      skillsMatrix,
      mcp: mcpList,
      memory: memoryList,
      backups: [],
    });
    assert.equal(overview.mcp.statuses[0]?.state, 'running');

    // Verify remaining response wrappers compile and parse cleanly
    assert.equal(
      UpdateToolSyncSettingsResponseSchema.parse({
        setting: {
          targetCli: 'pi',
          autoSyncSkills: false,
          autoSyncMcp: false,
          autoSyncMemory: false,
          updatedAt: NOW,
        },
        settings: [],
      }).setting.targetCli,
      'pi',
    );
    assert.equal(
      McpAssetResponseSchema.parse({
        server: {
          id: 'mcp_1',
          name: 'github',
          transport: 'stdio',
          command: 'npx',
          args: [],
          url: null,
          envKeys: [],
          bearerTokenEnvVar: null,
          lifecycle: 'stateless',
          scope: 'global',
          enabled: true,
          createdAt: NOW,
          updatedAt: NOW,
        },
      }).server.id,
      'mcp_1',
    );
    assert.equal(DeleteMcpAssetResponseSchema.parse({ deletedId: 'mcp_1' }).deletedId, 'mcp_1');
    assert.equal(
      MemoryAssetResponseSchema.parse({
        block: {
          id: 'mem_1',
          name: 'rules',
          title: 'Rules',
          scope: 'global',
          targetId: null,
          contentMd: '# Rules',
          priority: 100,
          enabled: true,
          createdAt: NOW,
          updatedAt: NOW,
        },
        warnings: [],
      }).block.id,
      'mem_1',
    );
    assert.equal(DeleteMemoryAssetResponseSchema.parse({ deletedId: 'mem_1' }).deletedId, 'mem_1');
    assert.equal(ListAssetBackupsResponseSchema.parse({ backups: [] }).backups.length, 0);

    const withdrawReq = WithdrawSkillTargetsRequestSchema.parse({
      skillIds: ['skill_tdd'],
      targetClis: ['claude-code', 'codex'],
    });
    assert.equal(withdrawReq.targetClis.length, 2);
    assert.equal(WithdrawSkillTargetsRequestSchema.safeParse({ targetClis: [] }).success, false);

    const withdrawResp = WithdrawSkillTargetsResponseSchema.parse({
      results: [
        {
          skillId: 'skill_tdd',
          skillName: 'tdd',
          targetCli: 'claude-code',
          targetPath: '/home/user/.claude/skills/tdd',
          status: 'withdrawn',
          backupId: '20261206090000_abcd1234',
        },
      ],
      centralIntact: true,
    });
    assert.equal(withdrawResp.centralIntact, true);

    const mcpPreviewReq = PreviewMcpSyncRequestSchema.parse({
      targetClis: ['codex', 'opencode'],
    });
    assert.equal(mcpPreviewReq.targetClis.length, 2);
    assert.equal(PreviewMcpSyncRequestSchema.safeParse({ targetClis: [] }).success, false);

    const mcpPreviewResp = PreviewMcpSyncResponseSchema.parse({
      targets: [
        {
          targetCli: 'codex',
          targetPath: '/home/user/.codex/config.toml',
          configFormat: 'toml',
          existed: true,
          hasConflict: false,
          hasChanges: true,
          beforeContent: '',
          afterContent: '[mcp_servers.demo]\ncommand = "node"\n',
          beforeSha256: null,
          afterSha256: 'abc123',
          addedServers: ['demo'],
          updatedServers: [],
          removedServers: [],
          unchangedServers: [],
          conflict: null,
        },
      ],
      hasAnyConflicts: false,
      hasAnyChanges: true,
    });
    assert.equal(mcpPreviewResp.hasAnyChanges, true);
  });
});
