import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { StateRootSecurityError } from '../config/index.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { BackupManager, computeSha256Hex } from './backup-manager.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('BackupManager', () => {
  let tmpRoot: string;
  let backupsDir: string;
  let targetRoot: string;

  beforeEach(() => {
    tmpRoot = makeTempDir('ad-backup-mgr-');
    backupsDir = path.join(tmpRoot, 'library', 'backups');
    targetRoot = path.join(tmpRoot, 'external');
    fs.mkdirSync(targetRoot, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('backs up and atomically rolls back single_file targets (existing and non-existing)', () => {
    const mgr = new BackupManager({ backupsDir });
    const configPath = path.join(targetRoot, 'opencode.jsonc');

    // 1. Backup when target does not exist yet
    const newBackup = mgr.createBackup({
      reason: 'mcp_sync',
      assetKind: 'mcp_server',
      assetId: 'mcp_1',
      targetCli: 'opencode',
      targetPath: configPath,
      summary: 'Initial MCP sync',
    });
    assert.equal(newBackup.storageKind, 'single_file');
    assert.equal(newBackup.originalExisted, false);
    assert.equal(newBackup.originalSha256, null);

    fs.writeFileSync(configPath, '{"mcp":{"a":{}}}\n', 'utf8');
    const rollbackNew = mgr.rollbackBackup(newBackup.backupId);
    assert.equal(rollbackNew.removedIfNew, true);
    assert.equal(rollbackNew.restoredSha256, null);
    assert.equal(fs.existsSync(configPath), false);

    // 2. Backup when target exists and verify SHA-256 restoration
    const originalBytes = '// original comment\n{"mcp":{}}\n';
    fs.writeFileSync(configPath, originalBytes, 'utf8');
    const existingBackup = mgr.createBackup({
      reason: 'mcp_sync',
      assetKind: 'mcp_server',
      assetId: 'mcp_1',
      targetCli: 'opencode',
      targetPath: configPath,
      summary: 'Update MCP config',
    });
    assert.equal(existingBackup.originalExisted, true);
    assert.equal(existingBackup.originalSha256, computeSha256Hex(originalBytes));

    fs.writeFileSync(configPath, '{"mutated":true}\n', 'utf8');
    const rollbackExisting = mgr.rollbackBackup(existingBackup.backupId);
    assert.equal(rollbackExisting.removedIfNew, false);
    assert.equal(rollbackExisting.restoredSha256, existingBackup.originalSha256);
    assert.equal(fs.readFileSync(configPath, 'utf8'), originalBytes);
  });

  it('backs up and atomically rolls back directory_tree skill targets with nested assets', () => {
    const mgr = new BackupManager({ backupsDir });
    const skillDir = path.join(targetRoot, 'skills', 'code-review');
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: code-review\n---\nOriginal\n', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'scripts', 'lint.mjs'), 'console.log("v1");\n', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'references', 'guide.md'), '# Guide v1\n', 'utf8');

    const entry = mgr.createBackup({
      reason: 'skill_sync',
      assetKind: 'skill',
      assetId: 'skill_cr',
      targetCli: 'codex',
      targetPath: skillDir,
      summary: 'Sync code-review to codex',
    });
    assert.equal(entry.storageKind, 'directory_tree');
    assert.equal(entry.originalExisted, true);
    assert.ok(entry.originalSha256);
    assert.deepEqual(Object.keys(entry.fileChecksums ?? {}).sort(), [
      'SKILL.md',
      'references/guide.md',
      'scripts/lint.mjs',
    ]);

    // Mutate target directory
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), 'Mutated\n', 'utf8');
    fs.rmSync(path.join(skillDir, 'references'), { recursive: true, force: true });
    fs.writeFileSync(path.join(skillDir, 'extra.txt'), 'unexpected\n', 'utf8');

    const restored = mgr.rollbackBackup(entry.backupId);
    assert.equal(restored.removedIfNew, false);
    assert.equal(restored.restoredSha256, entry.originalSha256);
    assert.equal(
      fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'),
      '---\nname: code-review\n---\nOriginal\n',
    );
    assert.equal(fs.readFileSync(path.join(skillDir, 'scripts', 'lint.mjs'), 'utf8'), 'console.log("v1");\n');
    assert.equal(fs.readFileSync(path.join(skillDir, 'references', 'guide.md'), 'utf8'), '# Guide v1\n');
    assert.equal(fs.existsSync(path.join(skillDir, 'extra.txt')), false);
  });

  it('enforces the 30 rolling backup cap and prunes oldest entries', () => {
    let tick = 0;
    const mgr = new BackupManager({
      backupsDir,
      now: () => {
        tick += 1;
        return new Date(Date.UTC(2026, 11, 6, 0, 0, tick));
      },
    });

    const filePath = path.join(targetRoot, 'CLAUDE.md');
    const createdIds: string[] = [];
    for (let i = 1; i <= 35; i += 1) {
      fs.writeFileSync(filePath, `version-${i}\n`, 'utf8');
      const entry = mgr.createBackup({
        reason: 'memory_sync',
        assetKind: 'memory_block',
        assetId: 'mem_1',
        targetCli: 'claude-code',
        targetPath: filePath,
        summary: `Sync #${i}`,
      });
      createdIds.push(entry.backupId);
    }

    const listed = mgr.listBackups();
    assert.equal(listed.length, 30);
    // Newest-first ordering: listed[0] is #35, listed[29] is #6; #1..#5 were pruned.
    assert.equal(listed[0]!.backupId, createdIds[34]);
    assert.equal(listed[29]!.backupId, createdIds[5]);
    for (let i = 0; i < 5; i += 1) {
      assert.equal(fs.existsSync(path.join(backupsDir, createdIds[i]!)), false);
    }
  });

  it('refuses rollback when backup payload checksum is tampered without mutating target', () => {
    const mgr = new BackupManager({ backupsDir });
    const targetPath = path.join(targetRoot, 'AGENTS.md');
    fs.writeFileSync(targetPath, 'original\n', 'utf8');

    const backup = mgr.createBackup({
      reason: 'memory_sync',
      assetKind: 'memory_block',
      assetId: 'mem_1',
      targetCli: 'codex',
      targetPath,
      summary: 'Backup AGENTS.md',
    });

    fs.writeFileSync(targetPath, 'current-intact\n', 'utf8');
    // Tamper with payload.bin
    fs.writeFileSync(path.join(backupsDir, backup.backupId, 'payload.bin'), 'tampered!\n', 'utf8');

    assert.throws(
      () => mgr.rollbackBackup(backup.backupId),
      (err) => err instanceof DaemonServiceError && err.code === 'BACKUP_CORRUPTED',
    );
    assert.equal(fs.readFileSync(targetPath, 'utf8'), 'current-intact\n');
  });

  it('rejects unexpected symlinks on rollback while allowing removal of Delegate-managed skill junctions', () => {
    const mgr = new BackupManager({ backupsDir });
    const fileTarget = path.join(targetRoot, 'mcp.json');
    const outsideFile = path.join(tmpRoot, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside', 'utf8');
    fs.writeFileSync(fileTarget, '{"mcpServers":{}}', 'utf8');

    const fileBackup = mgr.createBackup({
      reason: 'mcp_sync',
      assetKind: 'mcp_server',
      assetId: 'mcp_1',
      targetCli: 'cursor',
      targetPath: fileTarget,
      summary: 'Backup mcp.json',
    });

    // Replace fileTarget with symlink (on Windows, directory junction or symlink; test junction on dir or file symlink if supported)
    fs.rmSync(fileTarget);
    const skillTarget = path.join(targetRoot, 'skills', 'demo');
    fs.mkdirSync(path.dirname(skillTarget), { recursive: true });
    const realCentralSkill = path.join(tmpRoot, 'central-demo');
    fs.mkdirSync(realCentralSkill, { recursive: true });
    fs.writeFileSync(path.join(realCentralSkill, 'SKILL.md'), '---\nname: demo\n---\nhi\n', 'utf8');

    // Create backup BEFORE skill existed (originalExisted: false)
    const skillBackup = mgr.createBackup({
      reason: 'skill_sync',
      assetKind: 'skill',
      assetId: 'skill_demo',
      targetCli: 'claude-code',
      targetPath: skillTarget,
      summary: 'Initial skill junction sync',
    });
    assert.equal(skillBackup.originalExisted, false);

    // Mount junction at skillTarget
    fs.symlinkSync(realCentralSkill, skillTarget, process.platform === 'win32' ? 'junction' : 'dir');
    const rollbackJunction = mgr.rollbackBackup(skillBackup.backupId);
    assert.equal(rollbackJunction.removedIfNew, true);
    assert.equal(fs.existsSync(skillTarget), false);
    // Central skill directory must NOT be deleted when unlinking the junction!
    assert.equal(fs.existsSync(path.join(realCentralSkill, 'SKILL.md')), true);

    // Unexpected symlink when originalExisted === true on skill dir -> SYMLINK_REJECTED
    fs.mkdirSync(skillTarget, { recursive: true });
    fs.writeFileSync(path.join(skillTarget, 'SKILL.md'), '---\nname: demo\n---\nlocal\n', 'utf8');
    const existingSkillBackup = mgr.createBackup({
      reason: 'skill_sync',
      assetKind: 'skill',
      assetId: 'skill_demo',
      targetCli: 'claude-code',
      targetPath: skillTarget,
      summary: 'Backup existing skill dir',
    });
    fs.rmSync(skillTarget, { recursive: true, force: true });
    fs.symlinkSync(realCentralSkill, skillTarget, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => mgr.rollbackBackup(existingSkillBackup.backupId),
      (err) => err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
    );
    // Cleanup junction
    fs.unlinkSync(skillTarget);
    // Suppress unused variable warning on fileBackup
    assert.ok(fileBackup.backupId);
  });
});
