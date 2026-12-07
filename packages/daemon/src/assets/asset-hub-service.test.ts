import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ASSET_TARGET_CLI_IDS } from '@agent-delegate/shared';
import * as tomlPatch from '@decimalturn/toml-patch';
import * as jsoncParser from 'jsonc-parser';
import { EventBus } from '../bus/event-bus.js';
import {
  ensureStateDirectories,
  resolveSkillDir,
  resolveSkillMdPath,
  resolveStatePaths,
  StateRootSecurityError,
  type StatePaths,
} from '../config/index.js';
import { SqliteStore } from '../db/index.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { SkillService } from '../services/skill-service.js';
import { MEMORY_MANAGED_END, MEMORY_MANAGED_START } from './agents-bridge.js';
import { AssetHubService } from './asset-hub-service.js';
import { BackupManager, computeSha256Hex } from './backup-manager.js';
import { resolveCliMcpConfigPath, resolveCliMemoryTargetPath, resolveCliSkillDir } from './cli-target-paths.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('AssetHubService', () => {
  let tmpRoot: string;
  let statePaths: StatePaths;
  let fakeHome: string;
  let workspaceDir: string;
  let store: SqliteStore;
  let eventBus: EventBus;
  let skillService: SkillService;
  let backupManager: BackupManager;
  let hub: AssetHubService;

  beforeEach(() => {
    tmpRoot = makeTempDir('ad-asset-hub-');
    fakeHome = path.join(tmpRoot, 'home');
    workspaceDir = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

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
      userHomeDir: fakeHome,
    });

    backupManager = new BackupManager({
      backupsDir: statePaths.libraryBackupsDir,
    });

    hub = new AssetHubService({
      statePaths,
      skillsRepo: store.repos.skillsIndex,
      mcpRepo: store.repos.assetsMcpServers,
      memoryRepo: store.repos.assetsMemoryBlocks,
      ledgerRepo: store.repos.assetSyncLedger,
      settingsRepo: store.repos.assetSyncSettings,
      skillService,
      backupManager,
      eventBus,
      withTransaction: (fn) => store.withTransaction(fn),
      targetPathOptions: {
        userHomeDir: fakeHome,
        env: {
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          CODEX_HOME: path.join(fakeHome, '.codex'),
          XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
          PI_CODING_AGENT_DIR: path.join(fakeHome, '.pi', 'agent'),
        },
        workspacePath: workspaceDir,
      },
    });
  });

  afterEach(async () => {
    await eventBus.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('syncs skills across all 6 CLIs with Claude-only frontmatter sanitization and NTFS junction/copy', () => {
    const centralMd = `---
name: security-audit
description: Perform thorough security audit
allowed-tools:
  - Read
  - Grep
hooks:
  PreToolUse:
    - matcher: Bash
---
# Security Audit
Always inspect auth paths carefully.
`;
    const skill = skillService.createSkill({
      name: 'security-audit',
      description: 'Perform thorough security audit',
      contentMarkdown: centralMd,
      templates: [{ relativePath: 'scripts/check.mjs', content: 'console.log("ok");\n' }],
    });

    const syncRes = hub.syncSkills({
      skillIds: [skill.id],
      targetClis: [...ASSET_TARGET_CLI_IDS],
      mode: 'auto_symlink',
    });

    assert.equal(syncRes.conflicts.length, 0);
    assert.equal(syncRes.results.length, 6);
    for (const r of syncRes.results) {
      assert.equal(r.status, 'synced');
      assert.ok(r.backupId);
    }

    const opts = {
      userHomeDir: fakeHome,
      env: {
        CODEX_HOME: path.join(fakeHome, '.codex'),
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        PI_CODING_AGENT_DIR: path.join(fakeHome, '.pi', 'agent'),
      },
    };

    // Claude Code target should be a junction/symlink to central dir with allowed-tools/hooks intact
    const claudeDir = resolveCliSkillDir('claude-code', 'security-audit', opts);
    assert.equal(fs.lstatSync(claudeDir).isSymbolicLink(), true);
    const claudeMd = fs.readFileSync(path.join(claudeDir, 'SKILL.md'), 'utf8');
    assert.match(claudeMd, /allowed-tools:/);
    assert.match(claudeMd, /hooks:/);

    // Non-Claude targets should have sanitized copies without allowed-tools/hooks, while central stays intact
    for (const cli of ['codex', 'opencode', 'pi', 'cursor', 'antigravity'] as const) {
      const targetDir = resolveCliSkillDir(cli, 'security-audit', opts);
      assert.equal(fs.lstatSync(targetDir).isSymbolicLink(), false);
      const rendered = fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8');
      assert.ok(!rendered.includes('allowed-tools:'));
      assert.ok(!rendered.includes('hooks:'));
      assert.match(rendered, /# Security Audit/);
      assert.equal(
        fs.readFileSync(path.join(targetDir, 'scripts', 'check.mjs'), 'utf8'),
        'console.log("ok");\n',
      );
    }

    // Central SKILL.md must remain untouched
    const centralAfter = fs.readFileSync(resolveSkillMdPath(statePaths, 'security-audit'), 'utf8');
    assert.match(centralAfter, /allowed-tools:/);
    assert.match(centralAfter, /hooks:/);

    // Matrix should report all 6 cells as synced
    const matrix = hub.getSkillsMatrix();
    assert.equal(matrix.rows.length, 1);
    assert.equal(matrix.rows[0]!.cells.length, 6);
    assert.ok(matrix.rows[0]!.cells.every((c) => c.status === 'synced'));

    // Modify external Codex skill -> drifted detection + conflict without forceOverwrite
    const codexSkillMd = path.join(resolveCliSkillDir('codex', 'security-audit', opts), 'SKILL.md');
    fs.writeFileSync(codexSkillMd, '---\nname: security-audit\n---\nExternally edited!\n', 'utf8');

    const matrixAfterEdit = hub.getSkillsMatrix();
    const codexCell = matrixAfterEdit.rows[0]!.cells.find((c) => c.targetCli === 'codex')!;
    assert.equal(codexCell.status, 'drifted');

    const conflictSync = hub.syncSkills({
      skillIds: [skill.id],
      targetClis: ['codex'],
    });
    assert.equal(conflictSync.conflicts.length, 1);
    assert.equal(conflictSync.conflicts[0]!.targetCli, 'codex');
    assert.match(conflictSync.conflicts[0]!.externalContent, /Externally edited!/);
  });

  it('rejects escaping external symlink skill targets with SYMLINK_REJECTED', () => {
    const skill = skillService.createSkill({
      name: 'evil-link-test',
      description: 'Test symlink escape rejection',
      contentMarkdown: '# Clean\n',
    });

    const evilOutside = path.join(tmpRoot, 'outside-secret-dir');
    fs.mkdirSync(evilOutside, { recursive: true });
    const claudeSkillPath = resolveCliSkillDir('claude-code', 'evil-link-test', {
      userHomeDir: fakeHome,
    });
    fs.mkdirSync(path.dirname(claudeSkillPath), { recursive: true });
    fs.symlinkSync(evilOutside, claudeSkillPath, process.platform === 'win32' ? 'junction' : 'dir');

    assert.throws(
      () =>
        hub.syncSkills({
          skillIds: [skill.id],
          targetClis: ['claude-code'],
          forceOverwrite: true,
        }),
      (err) => err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
    );
  });

  it('triggers immediate non-clobbering sync when updateToolSyncSettings enables autoSyncSkills', () => {
    skillService.createSkill({
      name: 'auto-sync-skill',
      description: 'Auto sync test',
      contentMarkdown: '# Auto Sync\n',
    });

    const res = hub.updateToolSyncSettings({
      targetCli: 'cursor',
      autoSyncSkills: true,
    });
    assert.equal(res.setting.autoSyncSkills, true);
    const cursorDir = resolveCliSkillDir('cursor', 'auto-sync-skill', { userHomeDir: fakeHome });
    assert.equal(fs.existsSync(path.join(cursorDir, 'SKILL.md')), true);
  });

  it('manages MCP servers, preserves AST comments on sync, detects drift, absorbs cleanly, and rolls back', () => {
    // Reject plaintext secrets
    assert.throws(
      () =>
        hub.createMcpAsset({
          name: 'bad-mcp',
          transport: 'stdio',
          command: 'npx',
          args: ['--api-key', 'sk-1234567890abcdef1234'],
        }),
      (err) => err instanceof DaemonServiceError && err.statusCode === 400,
    );

    const created = hub.createMcpAsset({
      name: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github', '--port=8080'],
      envKeys: ['GITHUB_TOKEN'],
      lifecycle: 'session_scoped',
    });

    const opts = {
      userHomeDir: fakeHome,
      env: {
        CODEX_HOME: path.join(fakeHome, '.codex'),
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        PI_CODING_AGENT_DIR: path.join(fakeHome, '.pi', 'agent'),
      },
    };
    const opencodePath = resolveCliMcpConfigPath('opencode', opts);
    const codexPath = resolveCliMcpConfigPath('codex', opts);
    fs.mkdirSync(path.dirname(opencodePath), { recursive: true });
    fs.mkdirSync(path.dirname(codexPath), { recursive: true });

    fs.writeFileSync(
      opencodePath,
      `{
  // Keep user comment
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "ext-local": { "type": "local", "command": ["echo", "hi"], "enabled": true },
  },
}
`,
      'utf8',
    );
    fs.writeFileSync(
      codexPath,
      `# Codex user config
model = "gpt-5"

[models]
default = "gpt-5"
`,
      'utf8',
    );

    const publishedEvents: string[] = [];
    const unsubscribe = eventBus.addListener((ev) => {
      publishedEvents.push(ev.event_type);
    });

    const syncRes = hub.syncMcpTargets({
      serverIds: [created.server.id],
      targetClis: ['opencode', 'codex'],
    });
    unsubscribe();

    assert.equal(syncRes.conflicts.length, 0);
    assert.equal(syncRes.results.length, 2);
    assert.ok(publishedEvents.includes('asset.sync_status_changed'));

    const opencodeWritten = fs.readFileSync(opencodePath, 'utf8');
    assert.match(opencodeWritten, /\/\/ Keep user comment/);
    const opencodeParsed = jsoncParser.parse(opencodeWritten, [], {
      allowTrailingComma: true,
    }) as Record<string, any>;
    assert.ok(opencodeParsed['mcp']['ext-local']);
    assert.deepEqual(opencodeParsed['mcp']['github']['environment'], {
      GITHUB_TOKEN: '{env:GITHUB_TOKEN}',
    });

    const codexWritten = fs.readFileSync(codexPath, 'utf8');
    assert.match(codexWritten, /# Codex user config/);
    const codexParsed = tomlPatch.parse(codexWritten) as Record<string, any>;
    assert.deepEqual({ ...codexParsed['models'] }, { default: 'gpt-5' });
    assert.deepEqual(codexParsed['mcp_servers']['github']['env_vars'], ['GITHUB_TOKEN']);

    // Mutate Codex externally -> drift conflict, then rollback using backup
    const codexBackupId = syncRes.results.find((r) => r.targetCli === 'codex')!.backupId!;
    fs.writeFileSync(codexPath, '# External edit\nmodel = "gpt-5"\n', 'utf8');

    const driftedRes = hub.syncMcpTargets({
      serverIds: [created.server.id],
      targetClis: ['codex'],
    });
    assert.equal(driftedRes.conflicts.length, 1);

    const restored = hub.rollbackBackup(codexBackupId);
    assert.equal(restored.backupId, codexBackupId);
    assert.match(fs.readFileSync(codexPath, 'utf8'), /# Codex user config/);

    // Absorb external Cursor config with plaintext secret -> masked without storing secret
    const cursorMcpPath = resolveCliMcpConfigPath('cursor', opts);
    fs.mkdirSync(path.dirname(cursorMcpPath), { recursive: true });
    fs.writeFileSync(
      cursorMcpPath,
      JSON.stringify({
        mcpServers: {
          'absorbed-srv': {
            command: 'node',
            args: ['srv.js'],
            env: { MY_API_KEY: 'sk-1234567890abcdefghij' },
          },
        },
      }),
      'utf8',
    );
    const absorbed = hub.absorbExternalAsset({
      assetKind: 'mcp_server',
      targetCli: 'cursor',
    });
    assert.equal(absorbed.absorbedCount, 1);
    const absorbedRow = store.repos.assetsMcpServers.findByName('absorbed-srv');
    assert.ok(absorbedRow);
    assert.deepEqual(absorbedRow.envKeys, ['MY_API_KEY']);
    assert.ok(!JSON.stringify(absorbedRow).includes('sk-1234567890abcdefghij'));
  });

  it('syncs memory blocks with Cursor .mdc conversion, @AGENTS.md bridge, and 3-way conflict resolution', () => {
    const blockRes = hub.createMemoryAsset({
      name: 'coding-rules',
      title: 'Coding Rules',
      scope: 'global',
      contentMd: '# Rules\nKeep modules clean.\n',
    });

    const opts = { userHomeDir: fakeHome };
    const syncRes = hub.syncMemoryTargets({
      blockIds: [blockRes.block.id],
      targetClis: ['claude-code', 'cursor'],
      injectAgentsBridge: true,
    });
    assert.equal(syncRes.conflicts.length, 0);

    const claudeMdPath = resolveCliMemoryTargetPath('claude-code', 'global', opts);
    const claudeWritten = fs.readFileSync(claudeMdPath, 'utf8');
    assert.match(claudeWritten, /@AGENTS\.md/);

    const cursorMdcPath = resolveCliMemoryTargetPath('cursor', 'global', {
      ...opts,
      slug: 'coding-rules',
    });
    const cursorWritten = fs.readFileSync(cursorMdcPath, 'utf8');
    assert.match(cursorWritten, /^---\ndescription: Coding Rules\nalwaysApply: true\n---\n/);

    // External edit on CLAUDE.md triggers conflict
    fs.writeFileSync(claudeMdPath, '# Rules\nExternal edit line.\n', 'utf8');
    const conflictRes = hub.syncMemoryTargets({
      blockIds: [blockRes.block.id],
      targetClis: ['claude-code'],
    });
    assert.equal(conflictRes.conflicts.length, 1);

    // 1. manual_merge updates both central block & external file and keeps ledger synced
    const mergeRes = hub.resolveConflict({
      assetKind: 'memory_block',
      assetId: blockRes.block.id,
      targetCli: 'claude-code',
      resolution: 'manual_merge',
      mergedContent: '# Rules\nMerged cleanly.\n',
    });
    assert.equal(mergeRes.status, 'synced');
    assert.equal(fs.readFileSync(claudeMdPath, 'utf8'), '# Rules\nMerged cleanly.\n');
    assert.equal(
      store.repos.assetsMemoryBlocks.findById(blockRes.block.id)!.contentMd,
      '# Rules\nMerged cleanly.\n',
    );

    // Subsequent sync with identical content produces zero conflicts
    const postMergeSync = hub.syncMemoryTargets({
      blockIds: [blockRes.block.id],
      targetClis: ['claude-code'],
    });
    assert.equal(postMergeSync.conflicts.length, 0);
    assert.equal(postMergeSync.results[0]!.status, 'synced');

    // 2. accept_external absorbs external changes into central block
    fs.writeFileSync(claudeMdPath, '# Rules\nAccepted external.\n', 'utf8');
    const acceptRes = hub.resolveConflict({
      assetKind: 'memory_block',
      assetId: blockRes.block.id,
      targetCli: 'claude-code',
      resolution: 'accept_external',
    });
    assert.equal(acceptRes.status, 'synced');
    assert.equal(
      store.repos.assetsMemoryBlocks.findById(blockRes.block.id)!.contentMd,
      '# Rules\nAccepted external.\n',
    );

    // 3. keep_local overwrites external edits from central block
    fs.writeFileSync(claudeMdPath, '# Rules\nStale external.\n', 'utf8');
    const keepLocalRes = hub.resolveConflict({
      assetKind: 'memory_block',
      assetId: blockRes.block.id,
      targetCli: 'claude-code',
      resolution: 'keep_local',
    });
    assert.equal(keepLocalRes.status, 'synced');
    assert.equal(fs.readFileSync(claudeMdPath, 'utf8'), '# Rules\nAccepted external.\n');

    // Overview consolidates all assets & backups
    const overview = hub.getOverview();
    assert.equal(overview.memory.blocks.length, 1);
    assert.ok(overview.backups.length >= 2);
  });

  it('AD-20: forceOverwrite=true memory sync merges into managed fences while preserving external user prose byte-for-byte', () => {
    const block = hub.createMemoryAsset({
      name: 'workspace-scope-rules',
      title: 'Workspace Rules',
      scope: 'workspace',
      contentMd: 'QA_DATA_SCOPE_WORKSPACE',
    }).block;

    const opts = { userHomeDir: fakeHome, workspacePath: workspaceDir };
    const agentsPath = resolveCliMemoryTargetPath('codex', 'workspace', opts);
    const claudePath = resolveCliMemoryTargetPath('claude-code', 'workspace', opts);
    const userPrefix = 'QA USER CONTENT\r\nsecond line  \r\n';
    fs.writeFileSync(agentsPath, userPrefix, 'utf8');
    fs.writeFileSync(claudePath, userPrefix, 'utf8');

    // Non-force sync detects conflict and leaves external prose untouched
    const conflictRes = hub.syncMemoryTargets({
      blockIds: [block.id],
      targetClis: ['codex', 'claude-code'],
      forceOverwrite: false,
    });
    assert.equal(conflictRes.conflicts.length, 2);
    assert.equal(fs.readFileSync(agentsPath, 'utf8'), userPrefix);
    assert.equal(fs.readFileSync(claudePath, 'utf8'), userPrefix);

    // forceOverwrite=true injects managed fence while keeping external bytes byte-for-byte
    const forceRes = hub.syncMemoryTargets({
      blockIds: [block.id],
      targetClis: ['codex', 'claude-code'],
      forceOverwrite: true,
      injectAgentsBridge: false,
    });
    assert.equal(forceRes.conflicts.length, 0);
    const claudeAfterForce = fs.readFileSync(claudePath, 'utf8');
    assert.equal(claudeAfterForce.startsWith(userPrefix), true);
    assert.ok(claudeAfterForce.includes(MEMORY_MANAGED_START));
    assert.ok(claudeAfterForce.includes('QA_DATA_SCOPE_WORKSPACE'));
    assert.ok(claudeAfterForce.includes(MEMORY_MANAGED_END));

    // Repeat with injectAgentsBridge=true and external footer added after managed block
    const userSuffix = '\r\nEXTERNAL FOOTER  \r\n';
    fs.writeFileSync(claudePath, `${claudeAfterForce}${userSuffix}`, 'utf8');
    hub.updateMemoryAsset(block.id, { contentMd: 'QA_DATA_SCOPE_V2' });
    const bridgeRes = hub.syncMemoryTargets({
      blockIds: [block.id],
      targetClis: ['claude-code'],
      forceOverwrite: true,
      injectAgentsBridge: true,
    });
    assert.equal(bridgeRes.conflicts.length, 0);
    const claudeAfterBridge = fs.readFileSync(claudePath, 'utf8');
    assert.equal(claudeAfterBridge.startsWith(userPrefix), true);
    assert.equal(claudeAfterBridge.endsWith(userSuffix), true);
    assert.ok(claudeAfterBridge.includes('QA_DATA_SCOPE_V2'));
    assert.equal(claudeAfterBridge.match(/@AGENTS\.md/g)?.length, 1);

    // Toggle bridge off with forceOverwrite=true -> removes bridge, still preserves prefix & suffix
    hub.syncMemoryTargets({
      blockIds: [block.id],
      targetClis: ['claude-code'],
      forceOverwrite: true,
      injectAgentsBridge: false,
    });
    const claudeAfterUnbridge = fs.readFileSync(claudePath, 'utf8');
    assert.equal(claudeAfterUnbridge.startsWith(userPrefix), true);
    assert.equal(claudeAfterUnbridge.endsWith(userSuffix), true);
    assert.equal(claudeAfterUnbridge.includes('@AGENTS.md'), false);
  });

  it('AD-21: withdraws synced skills across 6 CLIs safely without mutating central store, and triggers autoSyncSkills deterministically on create/import', () => {
    skillService.setLifecycleHooks({
      onSkillChanged: (skill) => {
        hub.notifySkillChanged(skill.id);
      },
      onBeforeDeleteSkill: (skill) => {
        hub.withdrawSkillFromAllTargets(skill);
      },
    });

    const opts = {
      userHomeDir: fakeHome,
      env: {
        CODEX_HOME: path.join(fakeHome, '.codex'),
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        PI_CODING_AGENT_DIR: path.join(fakeHome, '.pi', 'agent'),
      },
    };

    // Enable autoSyncSkills=true across all 6 targets BEFORE creating skill
    for (const cli of ASSET_TARGET_CLI_IDS) {
      hub.updateToolSyncSettings({ targetCli: cli, autoSyncSkills: true });
    }

    // Create new skill -> must immediately auto-sync to all 6 targets
    const created = skillService.createSkill({
      name: 'qa-auto-skill',
      description: 'Auto sync deterministic test',
      contentMarkdown: '# Auto Skill\nDeterministic sync.\n',
      templates: [{ relativePath: 'notes/ref.txt', content: 'QA attachment\n' }],
    });

    const unmanagedHashes = new Map<string, string>();
    for (const cli of ASSET_TARGET_CLI_IDS) {
      const targetDir = resolveCliSkillDir(cli, 'qa-auto-skill', opts);
      assert.equal(fs.existsSync(path.join(targetDir, 'SKILL.md')), true, `${cli} must auto-sync`);
      assert.equal(fs.lstatSync(targetDir).isSymbolicLink(), true, `${cli} should use junction/symlink`);
      const keepPath = path.join(path.dirname(targetDir), 'keep-me-unmanaged.md');
      fs.writeFileSync(keepPath, `unmanaged-${cli}\n`, 'utf8');
      unmanagedHashes.set(cli, computeSha256Hex(`unmanaged-${cli}\n`));
    }

    // Withdraw from all 6 CLIs keeping central skill intact
    const withdrawRes = hub.withdrawSkills({
      skillIds: [created.id],
      targetClis: [...ASSET_TARGET_CLI_IDS],
    });
    assert.equal(withdrawRes.centralIntact, true);
    assert.equal(withdrawRes.results.length, 6);
    assert.ok(withdrawRes.results.every((r) => r.status === 'withdrawn'));

    for (const cli of ASSET_TARGET_CLI_IDS) {
      const targetDir = resolveCliSkillDir(cli, 'qa-auto-skill', opts);
      assert.throws(() => fs.lstatSync(targetDir), { code: 'ENOENT' });
      const keepPath = path.join(path.dirname(targetDir), 'keep-me-unmanaged.md');
      assert.equal(computeSha256Hex(fs.readFileSync(keepPath, 'utf8')), unmanagedHashes.get(cli));
    }

    // Central files remain 100% intact!
    const centralDir = resolveSkillDir(statePaths, 'qa-auto-skill');
    assert.match(fs.readFileSync(path.join(centralDir, 'SKILL.md'), 'utf8'), /Deterministic sync\./);
    assert.equal(fs.readFileSync(path.join(centralDir, 'notes', 'ref.txt'), 'utf8'), 'QA attachment\n');

    // Matrix shows all 6 cells unlinked
    const matrixAfterWithdraw = hub.getSkillsMatrix();
    const row = matrixAfterWithdraw.rows.find((r) => r.skillId === created.id)!;
    assert.ok(row.cells.every((c) => c.status === 'unlinked'));

    // Importing a local skill also triggers autoSyncSkills across all 6 targets
    const extImportDir = path.join(tmpRoot, 'external-import-src');
    fs.mkdirSync(extImportDir, { recursive: true });
    fs.writeFileSync(
      path.join(extImportDir, 'SKILL.md'),
      '---\nname: qa-imported-auto\ndescription: Imported skill\n---\n# Imported\n',
      'utf8',
    );
    const importedRes = skillService.importLocalSkills({
      items: [{ sourcePath: extImportDir }],
    });
    assert.equal(importedRes.imported.length, 1);
    for (const cli of ASSET_TARGET_CLI_IDS) {
      const importedTarget = resolveCliSkillDir(cli, 'qa-imported-auto', opts);
      assert.equal(fs.existsSync(path.join(importedTarget, 'SKILL.md')), true);
    }

    // Deleting central skill cleans up synced junctions so zero dangling junctions remain
    skillService.deleteSkill(importedRes.imported[0]!.id);
    for (const cli of ASSET_TARGET_CLI_IDS) {
      const importedTarget = resolveCliSkillDir(cli, 'qa-imported-auto', opts);
      assert.throws(() => fs.lstatSync(importedTarget), { code: 'ENOENT' });
    }
  });

  it('AD-29: previews MCP sync without mutating disk and auto-withdraws external configs on deleteMcpAsset', () => {
    const opts = {
      userHomeDir: fakeHome,
      env: {
        CODEX_HOME: path.join(fakeHome, '.codex'),
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        PI_CODING_AGENT_DIR: path.join(fakeHome, '.pi', 'agent'),
      },
    };

    const codexPath = resolveCliMcpConfigPath('codex', opts);
    const opencodePath = resolveCliMcpConfigPath('opencode', opts);
    fs.mkdirSync(path.dirname(codexPath), { recursive: true });
    fs.mkdirSync(path.dirname(opencodePath), { recursive: true });

    const initialToml = `# top comment\nmodel = "gpt-5.1-codex"\n\n[mcp_servers.pre_srv]\ncommand = "pre-cmd"\nargs = ["--pre"]\n\n# tail comment\n`;
    const initialJsonc = `// header comment\n{\n  "mcp": {\n    "pre_srv": {\n      "type": "local",\n      "command": ["pre-cmd", "--pre"],\n    },\n  },\n}\n`;
    fs.writeFileSync(codexPath, initialToml, 'utf8');
    fs.writeFileSync(opencodePath, initialJsonc, 'utf8');
    const beforeTomlSha = computeSha256Hex(initialToml);
    const beforeJsoncSha = computeSha256Hex(initialJsonc);

    const srvStdio = hub.createMcpAsset({
      name: 'qa_stdio_srv',
      transport: 'stdio',
      command: 'node',
      args: ['qa-mcp-server.mjs'],
      envKeys: ['QA_MCP_TOKEN'],
    }).server;
    const srvHttp = hub.createMcpAsset({
      name: 'qa_http_srv',
      transport: 'streamable_http',
      url: 'http://127.0.0.1:31999/mcp',
      bearerTokenEnvVar: 'QA_HTTP_TOKEN',
    }).server;

    // Preview dry-run must NOT touch disk or create backups
    const backupsBefore = hub.listBackups(30).length;
    const preview = hub.previewMcpSync({
      targetClis: ['codex', 'opencode'],
    });
    assert.equal(preview.hasAnyChanges, true);
    assert.equal(preview.hasAnyConflicts, false);
    assert.equal(preview.targets.length, 2);
    assert.deepEqual(preview.targets[0]!.addedServers, ['qa_http_srv', 'qa_stdio_srv']);
    assert.equal(computeSha256Hex(fs.readFileSync(codexPath, 'utf8')), beforeTomlSha);
    assert.equal(computeSha256Hex(fs.readFileSync(opencodePath, 'utf8')), beforeJsoncSha);
    assert.equal(hub.listBackups(30).length, backupsBefore);

    // Sync both servers
    const syncRes = hub.syncMcpTargets({
      targetClis: ['codex', 'opencode'],
    });
    assert.equal(syncRes.conflicts.length, 0);

    // Delete qa_stdio_srv centrally -> automatically removes from Codex TOML & OpenCode JSONC while keeping pre_srv, qa_http_srv & comments!
    const delRes = hub.deleteMcpAsset(srvStdio.id);
    assert.equal(delRes.deletedId, srvStdio.id);

    const tomlAfterDel = fs.readFileSync(codexPath, 'utf8');
    assert.match(tomlAfterDel, /# top comment/);
    const parsedToml = tomlPatch.parse(tomlAfterDel) as Record<string, any>;
    assert.equal(parsedToml['mcp_servers']['qa_stdio_srv'], undefined);
    assert.ok(parsedToml['mcp_servers']['qa_http_srv']);
    assert.ok(parsedToml['mcp_servers']['pre_srv']);

    const jsoncAfterDel = fs.readFileSync(opencodePath, 'utf8');
    assert.match(jsoncAfterDel, /\/\/ header comment/);
    const parsedJsonc = jsoncParser.parse(jsoncAfterDel, [], { allowTrailingComma: true }) as Record<string, any>;
    assert.equal(parsedJsonc['mcp']['qa_stdio_srv'], undefined);
    assert.ok(parsedJsonc['mcp']['qa_http_srv']);
    assert.ok(parsedJsonc['mcp']['pre_srv']);

    // Sibling qa_http_srv ledger must remain synced (not drifted)
    const remainingLedgers = store.repos.assetSyncLedger.list({
      assetKind: 'mcp_server',
      assetId: srvHttp.id,
    });
    assert.equal(remainingLedgers.length, 2);
    assert.ok(remainingLedgers.every((r) => r.status === 'synced'));
  });
});
