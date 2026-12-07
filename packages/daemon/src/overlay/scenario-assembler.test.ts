import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as tomlPatch from '@decimalturn/toml-patch';
import { EventBus } from '../bus/event-bus.js';
import { ensureStateDirectories, resolveStatePaths, type StatePaths } from '../config/index.js';
import { SqliteStore } from '../db/index.js';
import { evaluatePermissionPolicy, getStartupToolPolicy } from '../drivers/core/permission-policy.js';
import { McpHubService, McpPool } from '../mcp-hub/index.js';
import { SkillService } from '../services/skill-service.js';
import { PI_MCP_UNSUPPORTED_WARNING, ScenarioAssembler } from './scenario-assembler.js';
import { SessionOverlay } from './session-overlay.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('ScenarioAssembler + SessionOverlay Zero-Pollution & 4-Adapter Reconciliation', () => {
  let tmpRoot: string;
  let statePaths: StatePaths;
  let fakeHome: string;
  let officeDir: string;
  let store: SqliteStore;
  let eventBus: EventBus;
  let skillService: SkillService;
  let mcpPool: McpPool;
  let mcpHub: McpHubService;
  let assembler: ScenarioAssembler;
  let overlay: SessionOverlay;

  beforeEach(() => {
    tmpRoot = makeTempDir('ad-scenario-asm-');
    fakeHome = path.join(tmpRoot, 'home');
    officeDir = path.join(tmpRoot, 'office-docs');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(officeDir, { recursive: true });
    fs.writeFileSync(path.join(officeDir, 'proposal.md'), '# Proposal\n', 'utf8');

    statePaths = resolveStatePaths(path.join(tmpRoot, 'state'));
    ensureStateDirectories(statePaths);

    store = new SqliteStore({ dbPath: statePaths.dbPath });
    eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    skillService = new SkillService({
      statePaths,
      skillsRepo: store.repos.skillsIndex,
      rosterRepo: store.repos.rosterAgents,
      withTransaction: (fn) => store.withTransaction(fn),
      eventBus,
    });
    mcpPool = new McpPool({
      serversRepo: store.repos.assetsMcpServers,
      daemonToken: 'daemon_master_secret',
    });
    mcpHub = new McpHubService({
      pool: mcpPool,
      daemonToken: 'daemon_master_secret',
    });
    assembler = new ScenarioAssembler({
      statePaths,
      scenariosRepo: store.repos.scenarioProfiles,
      memoryRepo: store.repos.assetsMemoryBlocks,
      mcpRepo: store.repos.assetsMcpServers,
      skillsRepo: store.repos.skillsIndex,
      rosterRepo: store.repos.rosterAgents,
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      mcpHub,
      getBaseUrl: () => 'http://127.0.0.1:41999',
    });
    overlay = new SessionOverlay({
      statePaths,
      daemonToken: 'daemon_master_secret',
      userHomeDir: fakeHome,
    });
  });

  afterEach(async () => {
    await mcpHub.closeAll();
    await eventBus.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('assembles memory (UTF-8 bytes), skills from StatePaths.skillsDir, and MCP Hub across all 4 adapters with zero workspace pollution', async () => {
    const ws = store.repos.workspaces.create({
      id: 'ws_office',
      name: 'Office Docs',
      kind: 'folder',
      repoPath: officeDir,
    });
    const role = store.repos.rosterAgents.create({
      id: 'role_pm',
      displayName: 'Product Lead',
      adapterId: 'claude-code',
      skillIds: [],
    });
    const skill = skillService.createSkill({
      name: 'doc-audit',
      description: 'Audit office documents',
      contentMarkdown: '# Doc Audit\nCheck compliance.\n',
    });
    const memGlobal = store.repos.assetsMemoryBlocks.create({
      id: 'mem_g',
      name: 'global-tone',
      title: 'Global Tone',
      scope: 'global',
      contentMd: '中文规范与精确引用',
      priority: 10,
    });
    const memScenario = store.repos.assetsMemoryBlocks.create({
      id: 'mem_s',
      name: 'scenario-checklist',
      title: 'Scenario Checklist',
      scope: 'workspace',
      targetId: 'other_ws',
      contentMd: 'Verify PII redaction.',
      priority: 50,
    });
    const mcpDemo = store.repos.assetsMcpServers.create({
      id: 'mcp_demo',
      name: 'demo',
      transport: 'stdio',
      command: 'node',
      args: ['demo.mjs'],
      enabled: true,
    });
    const scenario = store.repos.scenarioProfiles.create({
      id: 'scen_office',
      name: 'Office Review',
      workspaceId: ws.id,
      defaultRoleId: role.id,
      memoryBlockIds: [memScenario.id],
      mcpMounts: [
        {
          mcpServerId: mcpDemo.id,
          name: 'demo',
          enabledTools: ['allowed_op'],
          allowedToolsMode: 'allowlist',
        },
      ],
      roleSkillGrants: [{ roleId: 'ALL', skillIds: [skill.id] }],
      isolationMode: 'local',
    });

    // 1. claude-code -> Streamable HTTP .mcp.json + X-Delegate-Run-Token + bounded allowedMcpTools
    const claudeAssembled = assembler.assemble({
      runId: 'run_claude',
      sessionId: 'sess_claude',
      adapterId: 'claude-code',
      rootKind: 'sessions',
      workspaceId: ws.id,
      rosterAgentId: role.id,
      scenarioProfileId: scenario.id,
      cwd: officeDir,
    });
    assert.ok(claudeAssembled.runToken !== null);
    assert.equal(claudeAssembled.initialReceipt.memoryBlocks.length, 2);
    // Priority DESC -> mem_s (50) before mem_g (10)
    assert.equal(claudeAssembled.initialReceipt.memoryBlocks[0]?.blockId, memScenario.id);
    assert.equal(
      claudeAssembled.initialReceipt.memoryBlocks[1]?.bytes,
      Buffer.byteLength('中文规范与精确引用', 'utf8'),
    );
    assert.equal(claudeAssembled.initialReceipt.skills[0]?.skillId, skill.id);
    assert.equal(claudeAssembled.initialReceipt.skills[0]?.status, 'mounted');
    assert.equal(claudeAssembled.initialReceipt.mcps[0]?.mcpServerId, mcpDemo.id);
    assert.deepEqual(claudeAssembled.allowedMcpTools, [
      'mcp__delegate_mcp_hub__demo__allowed_op',
      'demo__allowed_op',
    ]);

    const claudeMounted = await overlay.mountOverlay(claudeAssembled.mountInput);
    const claudeMcpJson = JSON.parse(fs.readFileSync(claudeMounted.mcpConfigPath, 'utf8')) as {
      mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }>;
    };
    assert.equal(claudeMcpJson.mcpServers['delegate_mcp_hub']?.type, 'http');
    assert.equal(
      claudeMcpJson.mcpServers['delegate_mcp_hub']?.url,
      'http://127.0.0.1:41999/api/mcp/hub',
    );
    assert.equal(
      claudeMcpJson.mcpServers['delegate_mcp_hub']?.headers?.['X-Delegate-Run-Token'],
      claudeAssembled.runToken,
    );
    assert.ok(claudeMounted.systemPromptContent.includes('### scenario-checklist'));
    assert.ok(claudeMounted.systemPromptContent.includes('中文规范与精确引用'));
    assert.equal(claudeMounted.env[claudeAssembled.runToken!], undefined);
    assert.equal(
      Object.values(claudeMounted.env).some((v) => v === claudeAssembled.runToken),
      false,
    );

    // Permission policy strictly allows only scenario-mounted Hub tools in readOnly & claudeAllowedTools
    const startupPolicy = getStartupToolPolicy({
      readOnly: true,
      allowedMcpTools: claudeAssembled.allowedMcpTools,
    });
    assert.ok(startupPolicy.claudeAllowedTools.includes('mcp__delegate_mcp_hub__demo__allowed_op'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: 'mcp__delegate_mcp_hub__demo__allowed_op',
        context: { cwd: officeDir, readOnly: true, allowedMcpTools: claudeAssembled.allowedMcpTools },
      }).decision,
      'allow',
    );
    assert.equal(
      evaluatePermissionPolicy({
        toolName: 'mcp__delegate_mcp_hub__demo__blocked_op',
        context: { cwd: officeDir, readOnly: true, allowedMcpTools: claudeAssembled.allowedMcpTools },
      }).decision,
      'deny',
    );

    // 2. codex -> mcp-stdio-bridge.mjs + AGENT_DELEGATE_MCP_RUN_TOKEN in config.toml
    const codexAssembled = assembler.assemble({
      runId: 'run_codex',
      sessionId: 'sess_codex',
      adapterId: 'codex',
      rootKind: 'sessions',
      workspaceId: ws.id,
      rosterAgentId: role.id,
      scenarioProfileId: scenario.id,
      cwd: officeDir,
    });
    assert.ok(codexAssembled.runToken !== null);
    assert.equal(codexAssembled.initialReceipt.claudeConfigDir, null);
    const codexMounted = await overlay.mountOverlay(codexAssembled.mountInput);
    const parsedToml = tomlPatch.parse(fs.readFileSync(codexMounted.codexConfigPath, 'utf8')) as {
      mcp_servers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>;
    };
    const codexHub = parsedToml.mcp_servers?.['delegate_mcp_hub'];
    assert.ok(codexHub !== undefined);
    assert.equal(codexHub.args?.[0]?.endsWith('mcp-stdio-bridge.mjs'), true);
    assert.equal(codexHub.env?.['AGENT_DELEGATE_MCP_URL'], 'http://127.0.0.1:41999/api/mcp/hub');
    assert.equal(codexHub.env?.['AGENT_DELEGATE_MCP_RUN_TOKEN'], codexAssembled.runToken);

    // 3. opencode -> remote delegate_mcp_hub in opencode.json
    const ocAssembled = assembler.assemble({
      runId: 'run_oc',
      sessionId: 'sess_oc',
      adapterId: 'opencode',
      rootKind: 'sessions',
      workspaceId: ws.id,
      rosterAgentId: role.id,
      scenarioProfileId: scenario.id,
      cwd: officeDir,
    });
    const ocMounted = await overlay.mountOverlay(ocAssembled.mountInput);
    const ocJson = JSON.parse(fs.readFileSync(ocMounted.opencodeConfigPath, 'utf8')) as {
      mcp: Record<string, { type: string; url: string; headers?: Record<string, string>; enabled: boolean }>;
    };
    assert.equal(ocJson.mcp['delegate_mcp_hub']?.type, 'remote');
    assert.equal(ocJson.mcp['delegate_mcp_hub']?.enabled, true);
    assert.equal(
      ocJson.mcp['delegate_mcp_hub']?.headers?.['X-Delegate-Run-Token'],
      ocAssembled.runToken,
    );

    // 4. pi -> skips Hub MCP honestly, issues NO runToken, emits warning, still injects memory + skills
    const piAssembled = assembler.assemble({
      runId: 'run_pi',
      sessionId: 'sess_pi',
      adapterId: 'pi',
      rootKind: 'sessions',
      workspaceId: ws.id,
      rosterAgentId: role.id,
      scenarioProfileId: scenario.id,
      cwd: officeDir,
    });
    assert.equal(piAssembled.runToken, null);
    assert.deepEqual(piAssembled.initialReceipt.mcps, []);
    assert.deepEqual(piAssembled.initialReceipt.warnings, [PI_MCP_UNSUPPORTED_WARNING]);
    assert.equal(piAssembled.initialReceipt.memoryBlocks.length, 2);
    assert.equal(piAssembled.initialReceipt.skills.length, 1);
    const piMounted = await overlay.mountOverlay(piAssembled.mountInput);
    assert.equal(piMounted.mountedSkills.length, 1);
    assert.ok(piMounted.systemPromptContent.includes('Verify PII redaction.'));

    // Zero office folder pollution across all 4 adapters!
    assert.deepEqual(fs.readdirSync(officeDir), ['proposal.md']);
  });

  it('AD-29 (A08): previewScenario emits Pi MCP capability warning pre-run without issuing runToken or touching disk', () => {
    const rolePi = store.repos.rosterAgents.create({
      id: 'role_pi',
      displayName: 'Pi Runner',
      adapterId: 'pi',
      skillIds: [],
    });
    const skill = skillService.createSkill({
      name: 'pi-preview-skill',
      description: 'Skill for preview',
      contentMarkdown: '# Preview\n',
    });
    const mem = store.repos.assetsMemoryBlocks.create({
      id: 'mem_preview',
      name: 'preview-mem',
      title: 'Preview Mem',
      scope: 'global',
      contentMd: 'Always check invariants.',
      priority: 10,
    });
    const mcpDemo = store.repos.assetsMcpServers.create({
      id: 'mcp_preview_srv',
      name: 'preview_srv',
      transport: 'stdio',
      command: 'node',
      args: ['srv.mjs'],
      enabled: true,
    });
    const scenario = store.repos.scenarioProfiles.create({
      id: 'scen_pi_preview',
      name: 'Pi Preview Scenario',
      memoryBlockIds: [mem.id],
      mcpMounts: [
        {
          mcpServerId: mcpDemo.id,
          name: 'preview_srv',
          enabledTools: ['tool_a'],
          allowedToolsMode: 'allowlist',
        },
      ],
      roleSkillGrants: [{ roleId: 'ALL', skillIds: [skill.id] }],
      isolationMode: 'worktree',
    });

    const piPreview = assembler.previewScenario({
      adapterId: 'pi',
      rosterAgentId: rolePi.id,
      scenarioProfileId: scenario.id,
    });
    assert.equal(piPreview.adapterId, 'pi');
    assert.equal(piPreview.mcpSupported, false);
    assert.deepEqual(piPreview.mcps, []);
    assert.equal(piPreview.summary.mcpsMounted, 0);
    assert.equal(piPreview.summary.mcpsRequested, 1);
    assert.equal(piPreview.summary.skillsMounted, 1);
    assert.equal(piPreview.summary.memoryCount, 1);
    assert.deepEqual(piPreview.warnings, [PI_MCP_UNSUPPORTED_WARNING]);

    const claudePreview = assembler.previewScenario({
      adapterId: 'claude-code',
      scenarioProfileId: scenario.id,
    });
    assert.equal(claudePreview.mcpSupported, true);
    assert.equal(claudePreview.mcps.length, 1);
    assert.deepEqual(claudePreview.warnings, []);
  });
});
