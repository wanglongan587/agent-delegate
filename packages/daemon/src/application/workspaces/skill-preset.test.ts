import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  type AdapterId,
  DEFAULT_DRIVER_CAPABILITIES,
  type DoctorReport,
  EventEnvelopeSchema,
  M3DomainEventSchema,
  MAX_MEMORY_MARKDOWN_BYTES,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import {
  ensureStateDirectories,
  isPosixPlatform,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  resolveSkillDir,
  resolveSkillMdPath,
  resolveStatePaths,
  type StatePaths,
} from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import {
  BUILTIN_ROSTER_PRESETS,
  BUILTIN_SKILL_SPECS,
  PRESETS_INITIALIZED_MARKER_FILENAME,
  PRESETS_V4_INITIALIZED_MARKER_FILENAME,
  PresetInitializer,
  RosterService,
  resolvePresetAdapterBinding,
} from './index.js';
import { getDefaultSkillScanRoots } from '../../adapters/local-fs/skill-fs-helpers.js';
import { SkillService } from '../../adapters/local-fs/skill-service.js';
import {
  formatSkillMarkdown,
  parseSkillFrontmatter,
} from '../../domain/workspaces/skill-frontmatter.js';

const DIR_SYMLINK_TYPE: 'dir' | 'junction' = isPosixPlatform() ? 'dir' : 'junction';

function canCreateFileSymlinks(): boolean {
  if (isPosixPlatform()) {
    return true;
  }
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-sym-probe-'));
  try {
    fs.writeFileSync(path.join(probeDir, 'target'), '1', 'utf8');
    fs.symlinkSync(path.join(probeDir, 'target'), path.join(probeDir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function getPosixMode(targetPath: string): number {
  return fs.lstatSync(targetPath).mode & 0o777;
}

function makeDoctorReport(
  adapters: ReadonlyArray<{
    adapterId: 'claude-code' | 'codex' | 'opencode' | 'pi';
    installed: boolean;
    authStatus: 'authenticated' | 'unauthenticated' | 'unknown';
    availableModels?: string[];
    quotaBlocked?: boolean;
    capabilities?: DoctorReport['adapters'][number]['capabilities'];
  }>,
): DoctorReport {
  return {
    ok: adapters.some((a) => a.installed),
    scannedAt: '2026-11-29T15:00:00.000Z',
    host: {
      platform: process.platform,
      arch: process.arch,
      release: '6.6.0',
      nodeVersion: process.versions.node,
      isWsl: false,
    },
    supervisorBackend: 'process_group',
    sqliteWal: true,
    stateDir: '/tmp/fake-state',
    git: {
      installed: true,
      executablePath: '/usr/bin/git',
      version: '2.43.0',
    },
    adapters: adapters.map((a) => ({
      adapterId: a.adapterId,
      installed: a.installed,
      executablePath: a.installed ? `/usr/bin/${a.adapterId}` : null,
      version: a.installed ? '1.0.0' : null,
      authStatus: a.authStatus,
      availableModels: a.availableModels ?? [],
      capabilities: a.capabilities ?? DEFAULT_DRIVER_CAPABILITIES[a.adapterId],
      ...(a.quotaBlocked === true
        ? {
            quota: {
              adapterId: a.adapterId,
              fetchedAt: '2026-11-29T15:00:00.000Z',
              primary: null,
              secondary: null,
              blocked: true,
            },
          }
        : {}),
    })),
  };
}

describe('W2-M3: SkillFrontmatter, SkillService, BuiltinPresets & PresetInitializer', () => {
  let rootDir: string;
  let homeDir: string;
  let statePaths: StatePaths;
  let store: SqliteStore;
  let eventBus: EventBus;
  let seqTick: number;
  let idSeq: number;

  const fixedNow = (): string => {
    seqTick += 1;
    const sec = String(seqTick % 60).padStart(2, '0');
    const min = String(Math.floor(seqTick / 60) % 60).padStart(2, '0');
    return `2026-11-29T16:${min}:${sec}.000Z`;
  };

  beforeEach(() => {
    seqTick = 0;
    idSeq = 0;
    rootDir = makeTempDir('ad-w2-m3-skill-');
    homeDir = path.join(rootDir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    statePaths = resolveStatePaths(path.join(rootDir, 'state'));
    ensureStateDirectories(statePaths);
    store = new SqliteStore({ dbPath: statePaths.dbPath });
    eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
  });

  afterEach(async () => {
    await eventBus.close();
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  describe('skill-frontmatter.ts', () => {
    it('parses CRLF, quoted/unquoted scalars, literal/folded blocks, and falls back cleanly', () => {
      const quoted =
        '---\r\nname: "my-skill"\r\ndescription: \'Quoted: #1\'\r\nunknown: ignored\r\n---\r\n# Body\r\n';
      assert.deepEqual(parseSkillFrontmatter(quoted), {
        name: 'my-skill',
        description: 'Quoted: #1',
      });

      const literal = [
        '---',
        'name: literal-skill',
        'description: |-',
        '  Line one',
        '  Line two',
        '---',
        'Body text',
      ].join('\n');
      assert.deepEqual(parseSkillFrontmatter(literal), {
        name: 'literal-skill',
        description: 'Line one\nLine two',
      });

      const folded = [
        '---',
        'name: folded-skill',
        'description: >',
        '  First sentence',
        '  continues here.',
        '',
        '  Second paragraph.',
        '---',
        'Body',
      ].join('\n');
      assert.deepEqual(parseSkillFrontmatter(folded), {
        name: 'folded-skill',
        description: 'First sentence continues here.\nSecond paragraph.',
      });

      const noFrontmatter = '\n\n# Fallback Heading\n\nDetails here.\n';
      assert.deepEqual(parseSkillFrontmatter(noFrontmatter, 'dir-fallback'), {
        name: 'dir-fallback',
        description: 'Fallback Heading',
      });

      assert.deepEqual(parseSkillFrontmatter(''), {
        name: null,
        description: '',
      });
    });

    it('formatSkillMarkdown preserves valid frontmatter and prepends clean YAML when omitted', () => {
      const existing = '---\r\nname: keep-me\r\ndescription: Existing desc\r\n---\r\n# Body\r\n';
      const preserved = formatSkillMarkdown('keep-me', 'Ignored desc', existing);
      assert.match(preserved, /^---\nname: keep-me\ndescription: Existing desc\n---\n# Body/);

      const prepended = formatSkillMarkdown(
        'new-skill',
        'Line: "special" #info',
        '# Title\n\nInstructions.',
      );
      const reparsed = parseSkillFrontmatter(prepended);
      assert.equal(reparsed.name, 'new-skill');
      assert.equal(reparsed.description, 'Line: "special" #info');
      assert.match(prepended, /# Title\n\nInstructions\./);
    });
  });

  describe('SkillService CRUD & Roster Pruning', () => {
    let skillService: SkillService;
    let rosterService: RosterService;

    beforeEach(() => {
      skillService = new SkillService({
        statePaths,
        skillsRepo: store.repos.skillsIndex,
        rosterRepo: store.repos.rosterAgents,
        withTransaction: (fn) => store.withTransaction(fn),
        eventBus,
        userHomeDir: homeDir,
        idGenerator: () => `skill_test_${++idSeq}`,
        now: fixedNow,
      });
      rosterService = new RosterService({
        localFs: nodeLocalFs,
        memoryFiles: memoryFilesAdapter,
        statePaths,
        rosterRepo: store.repos.rosterAgents,
        skillsRepo: store.repos.skillsIndex,
        eventBus,
        idGenerator: () => `agent_test_${++idSeq}`,
        now: fixedNow,
      });
    });

    it('creates, lists, gets detail, updates, renames, and deletes skills with 0700/0600 modes and events', () => {
      const created = skillService.createSkill({
        name: 'clean-arch',
        description: 'Clean architecture guidelines',
        contentMarkdown: '# Clean Arch\n\nKeep boundaries pure.\n',
        templates: [
          { relativePath: 'references/checklist.md', content: '- [ ] Check deps\n' },
          { relativePath: 'scripts/check.sh', content: '#!/usr/bin/env bash\necho ok\n' },
        ],
      });

      assert.equal(created.id, 'skill_test_1');
      assert.equal(created.name, 'clean-arch');
      assert.equal(created.description, 'Clean architecture guidelines');
      assert.equal(created.source, 'user');
      assert.equal(created.hasTemplates, true);
      assert.deepEqual(created.templateFiles, ['references/checklist.md', 'scripts/check.sh']);

      const skillDir = resolveSkillDir(statePaths, 'clean-arch');
      const skillMdPath = resolveSkillMdPath(statePaths, 'clean-arch');
      if (isPosixPlatform()) {
        assert.equal(getPosixMode(skillDir), PRIVATE_DIR_MODE);
        assert.equal(getPosixMode(skillMdPath), PRIVATE_FILE_MODE);
        assert.equal(
          getPosixMode(path.join(skillDir, 'references', 'checklist.md')),
          PRIVATE_FILE_MODE,
        );
      }

      assert.equal(skillService.listSkills().length, 1);
      const fetched = skillService.getSkillDetail(created.id);
      assert.deepEqual(fetched.templateFiles, ['references/checklist.md', 'scripts/check.sh']);
      assert.match(fetched.contentMarkdown, /Keep boundaries pure/);

      // Duplicate name rejected with 409 SKILL_ALREADY_EXISTS
      assert.throws(
        () =>
          skillService.createSkill({
            name: 'clean-arch',
            contentMarkdown: '# Dup',
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'SKILL_ALREADY_EXISTS',
      );

      // Invalid name rejected with 400 INVALID_SKILL_NAME
      for (const badName of ['../escape', '.hidden', '-flag', 'a..b', 'a/b']) {
        assert.throws(
          () =>
            skillService.createSkill({
              name: badName,
              contentMarkdown: '# Bad',
            }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'INVALID_SKILL_NAME',
        );
      }

      // Create second skill to verify rename conflict 409
      const second = skillService.createSkill({
        name: 'other-skill',
        contentMarkdown: '# Other\n',
      });
      assert.throws(
        () => skillService.updateSkill(created.id, { name: 'other-skill' }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'SKILL_ALREADY_EXISTS',
      );

      // Rename + update templates
      const renamed = skillService.updateSkill(created.id, {
        name: 'clean-arch-v2',
        description: 'Updated description',
        templates: [],
      });
      assert.equal(renamed.name, 'clean-arch-v2');
      assert.equal(renamed.description, 'Updated description');
      assert.equal(renamed.hasTemplates, false);
      assert.deepEqual(renamed.templateFiles, []);
      assert.equal(fs.existsSync(skillDir), false);
      assert.equal(fs.existsSync(resolveSkillMdPath(statePaths, 'clean-arch-v2')), true);

      // Attach renamed skill to a RosterAgent, then deleteSkill prunes skillIds atomically
      const agent = rosterService.createAgent({
        displayName: 'Architect',
        adapterId: 'claude-code',
        skillIds: [renamed.id, second.id],
      });

      const deleted = skillService.deleteSkill(renamed.id);
      assert.deepEqual(deleted, { id: renamed.id, deleted: true });
      assert.equal(fs.existsSync(resolveSkillDir(statePaths, 'clean-arch-v2')), false);

      const agentAfter = rosterService.getAgent(agent.id);
      assert.deepEqual(agentAfter.skillIds, [second.id]);

      assert.throws(
        () => skillService.getSkillDetail(renamed.id),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 404 &&
          err.code === 'SKILL_NOT_FOUND',
      );

      const events = eventBus.listEventsAfter(0).events;
      assert.deepEqual(
        events.map((e) => e.event_type),
        [
          'skill.created',
          'skill.created',
          'skill.updated',
          'roster_agent.created',
          'roster_agent.updated',
          'skill.deleted',
        ],
      );
      for (const env of events) {
        EventEnvelopeSchema.parse(env);
        M3DomainEventSchema.parse({ event_type: env.event_type, payload: env.payload });
        assert.equal(env.workspace_id, null);
      }
    });

    it('rejects template path targeting SKILL.md or traversal', () => {
      assert.throws(
        () =>
          skillService.createSkill({
            name: 'bad-tpl',
            contentMarkdown: '# Main',
            templates: [{ relativePath: 'SKILL.md', content: 'override' }],
          }),
        (err: unknown) => err instanceof DaemonServiceError && err.statusCode === 400,
      );

      assert.throws(
        () =>
          skillService.createSkill({
            name: 'bad-tpl-2',
            contentMarkdown: '# Main',
            templates: [{ relativePath: '../escape.txt', content: 'escape' }],
          }),
        (err: unknown) => err instanceof DaemonServiceError && err.statusCode === 400,
      );
    });
  });

  describe('Local Skill Scan & Atomic Import', () => {
    let skillService: SkillService;

    beforeEach(() => {
      skillService = new SkillService({
        statePaths,
        skillsRepo: store.repos.skillsIndex,
        rosterRepo: store.repos.rosterAgents,
        withTransaction: (fn) => store.withTransaction(fn),
        eventBus,
        userHomeDir: homeDir,
        idGenerator: () => `skill_imp_${++idSeq}`,
        now: fixedNow,
      });
    });

    it('getDefaultSkillScanRoots returns all 6 standard local skill directories', () => {
      const roots = getDefaultSkillScanRoots(homeDir);
      assert.deepEqual(roots, [
        path.join(homeDir, '.claude', 'skills'),
        path.join(homeDir, '.agents', 'skills'),
        path.join(homeDir, '.codex', 'skills'),
        path.join(homeDir, '.opencode', 'skills'),
        path.join(homeDir, '.config', 'opencode', 'skills'),
        path.join(homeDir, '.pi', 'agent', 'skills'),
      ]);
    });

    it('scans isolated $HOME safely without touching auth.json or .credentials.json, flagging invalid candidates', () => {
      // Create auth files that must NEVER be opened or read
      const codexAuth = path.join(homeDir, '.codex', 'auth.json');
      const piAuth = path.join(homeDir, '.pi', 'agent', 'auth.json');
      const claudeCreds = path.join(homeDir, '.claude', '.credentials.json');
      for (const p of [codexAuth, piAuth, claudeCreds]) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, '{"secret":"DO_NOT_READ"}\n', { mode: 0o000 });
      }

      // 1. Valid skill with template
      const claudeSkillDir = path.join(homeDir, '.claude', 'skills', 'alpha-review');
      fs.mkdirSync(path.join(claudeSkillDir, 'references'), { recursive: true });
      fs.writeFileSync(
        path.join(claudeSkillDir, 'SKILL.md'),
        '---\nname: alpha-review\ndescription: Alpha code review\n---\n# Alpha\n',
      );
      fs.writeFileSync(path.join(claudeSkillDir, 'references', 'rubric.md'), '# Rubric\n');

      // 2. Missing SKILL.md
      const missingMdDir = path.join(homeDir, '.agents', 'skills', 'broken-no-md');
      fs.mkdirSync(missingMdDir, { recursive: true });
      fs.writeFileSync(path.join(missingMdDir, 'notes.txt'), 'hi');

      // 3. Symlinked top-level skill dir
      const outsideSkill = path.join(rootDir, 'outside-skill');
      fs.mkdirSync(outsideSkill, { recursive: true });
      fs.writeFileSync(path.join(outsideSkill, 'SKILL.md'), '---\nname: outside\n---\n# Out\n');
      fs.mkdirSync(path.join(homeDir, '.opencode', 'skills'), { recursive: true });
      fs.symlinkSync(
        outsideSkill,
        path.join(homeDir, '.opencode', 'skills', 'sym-skill'),
        DIR_SYMLINK_TYPE,
      );

      // 4. Nested symlink escape inside skill dir
      const escapeSkill = path.join(homeDir, '.config', 'opencode', 'skills', 'escape-skill');
      fs.mkdirSync(escapeSkill, { recursive: true });
      fs.writeFileSync(path.join(escapeSkill, 'SKILL.md'), '---\nname: escape-skill\n---\n# Esc\n');
      if (canCreateFileSymlinks()) {
        const outsideSecret = path.join(rootDir, 'outside-secret.txt');
        fs.writeFileSync(outsideSecret, 'TOP SECRET');
        fs.symlinkSync(outsideSecret, path.join(escapeSkill, 'leak.txt'));
      } else {
        const outsideSecretDir = path.join(rootDir, 'outside-secret-dir');
        fs.mkdirSync(outsideSecretDir, { recursive: true });
        fs.writeFileSync(path.join(outsideSecretDir, 'secret.txt'), 'TOP SECRET');
        fs.symlinkSync(outsideSecretDir, path.join(escapeSkill, 'leak-dir'), DIR_SYMLINK_TYPE);
      }

      // Pre-create 'alpha-review' in DB to verify alreadyImported & conflictingSkillId
      const existing = skillService.createSkill({
        name: 'alpha-review',
        contentMarkdown: '# Existing\n',
      });

      const scanRes = skillService.scanLocalSkills();
      assert.equal(scanRes.rootsScanned.length, 6);

      const bySource = new Map(scanRes.candidates.map((c) => [path.basename(c.sourceDir), c]));
      const alpha = bySource.get('alpha-review');
      assert.ok(alpha);
      assert.equal(alpha.valid, true);
      assert.equal(alpha.validationError, null);
      assert.equal(alpha.hasTemplates, true);
      assert.equal(alpha.alreadyImported, true);
      assert.equal(alpha.conflictingSkillId, existing.id);

      const broken = bySource.get('broken-no-md');
      assert.ok(broken);
      assert.equal(broken.valid, false);
      assert.ok(broken.validationError);

      const sym = bySource.get('sym-skill');
      assert.ok(sym);
      assert.equal(sym.valid, false);
      assert.ok(sym.validationError);

      const esc = bySource.get('escape-skill');
      assert.ok(esc);
      assert.equal(esc.valid, false);
      assert.ok(esc.validationError);

      // Restore permissions on auth files so afterEach rmSync succeeds cleanly
      for (const p of [codexAuth, piAuth, claudeCreds]) {
        fs.chmodSync(p, 0o600);
      }
    });

    it('rejects symlink escapes, special files, stateDir imports, and pre-validates before mutating; deep-copies & overwrites atomically', () => {
      const validDir = path.join(homeDir, '.claude', 'skills', 'my-imported');
      fs.mkdirSync(path.join(validDir, 'helpers'), { recursive: true });
      fs.writeFileSync(
        path.join(validDir, 'SKILL.md'),
        '---\nname: my-imported\ndescription: Imported skill\n---\n# Imported\n',
      );
      fs.writeFileSync(path.join(validDir, 'helpers', 'template.txt'), 'hello template\n');
      const fileSymlinksSupported = canCreateFileSymlinks();
      if (fileSymlinksSupported) {
        // Intra-root symlink to a regular file -> safely dereferenced into a 0600 regular file
        fs.symlinkSync(
          path.join(validDir, 'helpers', 'template.txt'),
          path.join(validDir, 'alias.txt'),
        );
      }

      // Bad skill with escaping symlink
      const badDir = path.join(homeDir, '.claude', 'skills', 'bad-escape');
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, 'SKILL.md'), '---\nname: bad-escape\n---\n# Bad\n');
      if (fileSymlinksSupported) {
        const outsideFile = path.join(rootDir, 'secret.txt');
        fs.writeFileSync(outsideFile, 'nope');
        fs.symlinkSync(outsideFile, path.join(badDir, 'leak.txt'));
      } else {
        const outsideEscapeDir = path.join(rootDir, 'outside-bad-dir');
        fs.mkdirSync(outsideEscapeDir, { recursive: true });
        fs.writeFileSync(path.join(outsideEscapeDir, 'secret.txt'), 'nope');
        fs.symlinkSync(outsideEscapeDir, path.join(badDir, 'leak-dir'), DIR_SYMLINK_TYPE);
      }

      // Pre-validation rejects entire batch if ANY item is invalid (validDir must NOT be imported!)
      assert.throws(
        () =>
          skillService.importLocalSkills({
            items: [{ sourcePath: validDir }, { sourcePath: badDir }],
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'SKILL_PATH_ESCAPE',
      );
      assert.equal(skillService.listSkills().length, 0);

      // Rejects importing from inside statePaths.stateDir
      const internalManaged = skillService.createSkill({
        name: 'internal-one',
        contentMarkdown: '# Internal\n',
      });
      assert.throws(
        () =>
          skillService.importLocalSkills({
            items: [{ sourcePath: path.dirname(internalManaged.skillMdPath), name: 'reimported' }],
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'SKILL_PATH_ESCAPE',
      );

      // Rejects FIFO special file on POSIX
      if (isPosixPlatform()) {
        const fifoDir = path.join(homeDir, '.claude', 'skills', 'fifo-skill');
        fs.mkdirSync(fifoDir, { recursive: true });
        fs.writeFileSync(path.join(fifoDir, 'SKILL.md'), '---\nname: fifo-skill\n---\n# FIFO\n');
        execFileSync('mkfifo', [path.join(fifoDir, 'pipe.fifo')]);
        assert.throws(
          () => skillService.importLocalSkills({ items: [{ sourcePath: fifoDir }] }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'NOT_A_REGULAR_FILE',
        );
      }

      // Rejects oversized SKILL.md (> 1 MiB)
      const hugeDir = path.join(homeDir, '.claude', 'skills', 'huge-skill');
      fs.mkdirSync(hugeDir, { recursive: true });
      fs.writeFileSync(
        path.join(hugeDir, 'SKILL.md'),
        `---\nname: huge-skill\n---\n${'a'.repeat(MAX_MEMORY_MARKDOWN_BYTES + 10)}`,
      );
      assert.throws(
        () => skillService.importLocalSkills({ items: [{ sourcePath: hugeDir }] }),
        (err: unknown) => err instanceof DaemonServiceError && err.statusCode === 400,
      );

      // Valid deep-copy import
      const importedRes = skillService.importLocalSkills({
        items: [{ sourcePath: validDir }],
      });
      assert.equal(importedRes.imported.length, 1);
      const imp = importedRes.imported[0]!;
      assert.equal(imp.name, 'my-imported');
      assert.equal(imp.source, 'imported');
      assert.equal(imp.originPath, fs.realpathSync(validDir));
      assert.equal(imp.hasTemplates, true);

      const managedDir = resolveSkillDir(statePaths, 'my-imported');
      if (fileSymlinksSupported) {
        const aliasCopy = path.join(managedDir, 'alias.txt');
        assert.equal(fs.lstatSync(aliasCopy).isSymbolicLink(), false);
        assert.equal(fs.lstatSync(aliasCopy).isFile(), true);
        assert.equal(fs.readFileSync(aliasCopy, 'utf8'), 'hello template\n');
        if (isPosixPlatform()) {
          assert.equal(getPosixMode(managedDir), PRIVATE_DIR_MODE);
          assert.equal(getPosixMode(aliasCopy), PRIVATE_FILE_MODE);
        }
      } else {
        const templateCopy = path.join(managedDir, 'helpers', 'template.txt');
        assert.equal(fs.lstatSync(templateCopy).isFile(), true);
        assert.equal(fs.readFileSync(templateCopy, 'utf8'), 'hello template\n');
      }

      // Duplicate import without overwrite fails 409
      assert.throws(
        () => skillService.importLocalSkills({ items: [{ sourcePath: validDir }] }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'SKILL_ALREADY_EXISTS',
      );

      // Overwrite succeeds cleanly and updates content
      fs.writeFileSync(
        path.join(validDir, 'SKILL.md'),
        '---\nname: my-imported\ndescription: Updated imported desc\n---\n# Imported v2\n',
      );
      const overwriteRes = skillService.importLocalSkills({
        items: [{ sourcePath: validDir, overwrite: true }],
      });
      assert.equal(overwriteRes.imported.length, 1);
      assert.equal(overwriteRes.imported[0]!.description, 'Updated imported desc');
      assert.equal(overwriteRes.imported[0]!.id, imp.id);
      assert.match(skillService.getSkillDetail(imp.id).contentMarkdown, /Imported v2/);

      // No leftover temp/backup directories inside skillsDir
      const entries = fs.readdirSync(statePaths.skillsDir);
      assert.equal(
        entries.some((e) => e.startsWith('.import.')),
        false,
      );

      const importEvents = eventBus
        .listEventsAfter(0)
        .events.filter((e) => e.event_type === 'skill.imported');
      assert.equal(importEvents.length, 2);
      for (const env of importEvents) {
        M3DomainEventSchema.parse({ event_type: env.event_type, payload: env.payload });
      }
    });
  });

  describe('Builtin Presets & PresetInitializer', () => {
    let skillService: SkillService;
    let rosterService: RosterService;
    let initializer: PresetInitializer;

    beforeEach(() => {
      skillService = new SkillService({
        statePaths,
        skillsRepo: store.repos.skillsIndex,
        rosterRepo: store.repos.rosterAgents,
        withTransaction: (fn) => store.withTransaction(fn),
        eventBus,
        userHomeDir: homeDir,
        now: fixedNow,
      });
      rosterService = new RosterService({
        localFs: nodeLocalFs,
        memoryFiles: memoryFilesAdapter,
        statePaths,
        rosterRepo: store.repos.rosterAgents,
        skillsRepo: store.repos.skillsIndex,
        eventBus,
        now: fixedNow,
      });
      initializer = new PresetInitializer({
        localFs: nodeLocalFs,
        statePaths,
        skillsRepo: store.repos.skillsIndex,
        rosterRepo: store.repos.rosterAgents,
        skillService,
        rosterService,
        eventBus,
        isStoreOpen: () => store.isOpen,
        now: fixedNow,
      });
    });

    it('exposes 3 builtin skills and 7 v4 builtin roster specs with only Main Planner canDelegate=true', () => {
      assert.equal(BUILTIN_SKILL_SPECS.length, 3);
      assert.equal(BUILTIN_ROSTER_PRESETS.length, 7);

      assert.deepEqual(
        BUILTIN_ROSTER_PRESETS.map((p) => [p.id, p.monogram, p.domain, p.canDelegate]),
        [
          ['preset_main_planner', 'MP', 'engineering', true],
          ['preset_architect', 'AR', 'engineering', false],
          ['preset_backend_executor', 'BE', 'engineering', false],
          ['preset_frontend_executor', 'FE', 'engineering', false],
          ['preset_code_reviewer', 'SR', 'engineering', false],
          ['preset_product_strategist', 'PM', 'office', false],
          ['preset_data_compliance', 'DA', 'office', false],
        ],
      );
    });

    it('initializeOnStartup handles 0 CLIs installed without failing, preserves empty events_log, and honors marker persistence across restarts', async () => {
      const zeroDoctor = makeDoctorReport([
        { adapterId: 'claude-code', installed: false, authStatus: 'unknown' },
        { adapterId: 'codex', installed: false, authStatus: 'unknown' },
        { adapterId: 'opencode', installed: false, authStatus: 'unknown' },
        { adapterId: 'pi', installed: false, authStatus: 'unknown' },
      ]);

      const firstBoot = await initializer.initializeOnStartup(zeroDoctor);
      assert.equal(firstBoot.initialized, true);
      assert.deepEqual(firstBoot.createdSkillIds.slice().sort(), [
        'builtin_skill_code_review',
        'builtin_skill_grilling',
        'builtin_skill_tdd',
      ]);
      assert.equal(firstBoot.createdAgentIds.length, 7);
      assert.equal(firstBoot.updatedAgentIds.length, 0);
      assert.equal(firstBoot.agents.length, 7);
      for (const agent of firstBoot.agents) {
        assert.equal(agent.isBuiltinPreset, true);
        assert.equal(agent.enabled, false);
        assert.equal(agent.model, null);
      }

      // Critical Wave 1 invariant: boot initialization emits ZERO EventBus events
      assert.equal(eventBus.getLatestSeqId(), 0);
      assert.equal(eventBus.listEventsAfter(0).events.length, 0);

      // Both v1 and v4 marker files exist with 0600 mode
      const markerPath = path.join(statePaths.stateDir, PRESETS_INITIALIZED_MARKER_FILENAME);
      const v4MarkerPath = path.join(statePaths.stateDir, PRESETS_V4_INITIALIZED_MARKER_FILENAME);
      assert.equal(fs.existsSync(markerPath), true);
      assert.equal(fs.existsSync(v4MarkerPath), true);
      if (isPosixPlatform()) {
        assert.equal(getPosixMode(markerPath), PRIVATE_FILE_MODE);
        assert.equal(getPosixMode(v4MarkerPath), PRIVATE_FILE_MODE);
      }

      // User deletes one preset agent; subsequent startup MUST NOT resurrect it or emit events
      rosterService.deleteAgent('preset_data_compliance', { emitEvents: false });
      const secondBoot = await initializer.initializeOnStartup(zeroDoctor);
      assert.equal(secondBoot.initialized, false);
      assert.equal(secondBoot.createdSkillIds.length, 0);
      assert.equal(secondBoot.createdAgentIds.length, 0);
      assert.equal(rosterService.listAgents().length, 6);
      assert.equal(eventBus.getLatestSeqId(), 0);

      // Explicit initialize() restores ONLY the missing preset and publishes events
      const explicitInit = await initializer.initialize(zeroDoctor);
      assert.equal(explicitInit.initialized, true);
      assert.deepEqual(explicitInit.createdAgentIds, ['preset_data_compliance']);
      assert.equal(explicitInit.updatedAgentIds.length, 0);
      assert.equal(explicitInit.skippedAgentIds.length, 6);

      // rebindDisabledPresets binds newly created presets with 0 events when emitEvents: false
      const seqBeforeRebind = eventBus.getLatestSeqId();
      const readyDoctor = makeDoctorReport([
        {
          adapterId: 'claude-code',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['claude-sonnet-4-5'],
        },
        { adapterId: 'codex', installed: false, authStatus: 'unknown' },
        { adapterId: 'opencode', installed: false, authStatus: 'unknown' },
        { adapterId: 'pi', installed: false, authStatus: 'unknown' },
      ]);
      const reboundRes = await initializer.rebindDisabledPresets(readyDoctor, {
        targetAgentIds: ['preset_data_compliance'],
        emitEvents: false,
      });
      assert.deepEqual(reboundRes.updatedAgentIds, ['preset_data_compliance']);
      assert.equal(rosterService.getAgent('preset_data_compliance').enabled, true);
      assert.equal(rosterService.getAgent('preset_data_compliance').adapterId, 'claude-code');
      assert.equal(rosterService.getAgent('preset_main_planner').enabled, false);
      assert.equal(eventBus.getLatestSeqId(), seqBeforeRebind);

      const events = eventBus.listEventsAfter(0).events;
      assert.deepEqual(
        events.map((e) => e.event_type),
        ['roster_agent.created', 'presets.initialized'],
      );
      for (const env of events) {
        M3DomainEventSchema.parse({ event_type: env.event_type, payload: env.payload });
      }
    });

    it('upgrades v1 DB safely via presets_v4_initialized.json and decoupled ScenarioProfile seeding', async () => {
      // Simulate pre-existing M0/v1 state: v1 marker present, v4 marker absent,
      // custom Main Planner + legacy preset_test_expert, user deleted preset_backend_executor, 0 scenarios.
      fs.writeFileSync(
        path.join(statePaths.stateDir, PRESETS_INITIALIZED_MARKER_FILENAME),
        JSON.stringify({ version: 1, initializedAt: '2026-11-01T00:00:00.000Z' }),
        { mode: 0o600 },
      );
      rosterService.createAgent(
        { displayName: 'Legacy Custom Planner', adapterId: 'claude-code' },
        { id: 'preset_main_planner', isBuiltinPreset: true, emitEvents: false },
      );
      rosterService.createAgent(
        { displayName: 'Test Expert', adapterId: 'pi' },
        { id: 'preset_test_expert', isBuiltinPreset: true, emitEvents: false },
      );

      const zeroDoctor = makeDoctorReport([
        { adapterId: 'claude-code', installed: false, authStatus: 'unknown' },
        { adapterId: 'codex', installed: false, authStatus: 'unknown' },
        { adapterId: 'opencode', installed: false, authStatus: 'unknown' },
        { adapterId: 'pi', installed: false, authStatus: 'unknown' },
      ]);

      const upgradeBoot = await initializer.initializeOnStartup(zeroDoctor);
      assert.equal(upgradeBoot.initialized, true);
      assert.deepEqual(upgradeBoot.createdAgentIds.slice().sort(), [
        'preset_architect',
        'preset_data_compliance',
        'preset_product_strategist',
      ]);
      assert.equal(eventBus.getLatestSeqId(), 0);

      // Existing user edits and legacy preset_test_expert preserved; deleted v1 preset not resurrected
      assert.equal(
        rosterService.getAgent('preset_main_planner').displayName,
        'Legacy Custom Planner',
      );
      assert.equal(rosterService.getAgent('preset_test_expert').displayName, 'Test Expert');
      assert.equal(store.repos.rosterAgents.findById('preset_backend_executor'), null);

      // User deletes a v4 role; subsequent startup respects deletion!
      rosterService.deleteAgent('preset_data_compliance', { emitEvents: false });

      const nextBoot = await initializer.initializeOnStartup(zeroDoctor);
      assert.equal(nextBoot.initialized, false);
      assert.equal(store.repos.rosterAgents.findById('preset_data_compliance'), null);
      assert.equal(eventBus.getLatestSeqId(), 0);
    });

    it('keeps Pi available for other presets and repairs a legacy Pi planner only on explicit rebinding', async () => {
      const pi = { adapterId: 'pi', installed: true, authStatus: 'authenticated' } as const;
      await initializer.initialize(
        makeDoctorReport([
          pi,
          { adapterId: 'codex', installed: true, authStatus: 'unauthenticated' },
        ]),
      );
      const plannerId = 'preset_main_planner';
      assert.equal(rosterService.getAgent(plannerId).enabled, false);
      assert.equal(rosterService.getAgent('preset_code_reviewer').adapterId, 'pi');
      assert.equal(rosterService.getAgent('preset_code_reviewer').enabled, true);

      // Legacy pre-guard DB state: a Planner bound to pi written straight through the repository
      // (the roster guard now rejects this binding for user-facing writes).
      store.repos.rosterAgents.update(plannerId, {
        adapterId: 'pi',
        enabled: true,
        displayName: 'My planner',
        updatedAt: new Date().toISOString(),
      });
      const doctor = makeDoctorReport([
        pi,
        {
          adapterId: 'codex',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['gpt-5'],
        },
      ]);
      const normalInit = await initializer.initialize(doctor);
      assert.deepEqual(normalInit.updatedAgentIds, []);
      assert.equal(rosterService.getAgent(plannerId).adapterId, 'pi');

      const rebind = await initializer.initialize(doctor, { rebindDisabledPresets: true });
      assert.deepEqual(rebind.updatedAgentIds, [plannerId]);
      const planner = rosterService.getAgent(plannerId);
      assert.equal(planner.adapterId, 'codex');
      assert.equal(planner.enabled, true);
      assert.equal(planner.displayName, 'My planner');
    });

    it('binds preset_main_planner to certified Pi on a Pi-only machine with built-in MCP support', async () => {
      const doctor = makeDoctorReport([
        {
          adapterId: 'pi',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['magpie/group/dynamic'],
          capabilities: {
            interactiveApproval: true,
            mcpStreamableHttp: true,
            mcpStdio: true,
            persistentProcess: true,
          },
        },
        { adapterId: 'claude-code', installed: false, authStatus: 'unknown' },
        { adapterId: 'codex', installed: false, authStatus: 'unknown' },
        { adapterId: 'opencode', installed: false, authStatus: 'unknown' },
      ]);
      await initializer.initialize(doctor);
      const planner = rosterService.getAgent('preset_main_planner');
      assert.equal(planner.adapterId, 'pi');
      assert.equal(planner.enabled, true);
      assert.equal(planner.canDelegate, true);
    });

    it('initialize binds authenticated installed adapters, preserves user edits, and serializes concurrent calls safely', async () => {
      const doctor = makeDoctorReport([
        {
          adapterId: 'claude-code',
          installed: true,
          authStatus: 'unauthenticated',
          availableModels: ['claude-sonnet-4-5'],
        },
        {
          adapterId: 'codex',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['gpt-5', 'o3'],
        },
        {
          adapterId: 'opencode',
          installed: false,
          authStatus: 'unknown',
        },
        {
          adapterId: 'pi',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['claude-sonnet-4-5'],
        },
      ]);

      // Concurrent calls share single-flight/serialized queue cleanly without unique conflicts
      const [resA, resB] = await Promise.all([
        initializer.initialize(doctor),
        initializer.initialize(doctor),
      ]);
      await initializer.whenIdle();

      assert.equal(resA.initialized, true);
      assert.equal(resA.createdAgentIds.length, 7);
      assert.equal(resB.initialized, false);
      assert.equal(resB.createdAgentIds.length, 0);

      // Main Planner prefers ['claude-code', 'codex', ...]; since codex is authenticated while claude-code is unauthenticated, Tier 1 picks codex!
      const planner = rosterService.getAgent('preset_main_planner');
      assert.equal(planner.adapterId, 'codex');
      assert.equal(planner.model, 'gpt-5');
      assert.equal(planner.enabled, true);
      assert.equal(planner.monogram, 'MP');
      assert.equal(planner.domain, 'engineering');
      assert.equal(planner.canDelegate, true);

      // Security Reviewer preserves preset_code_reviewer ID and monogram SR
      const reviewer = rosterService.getAgent('preset_code_reviewer');
      assert.equal(reviewer.displayName, 'Security Reviewer');
      assert.equal(reviewer.monogram, 'SR');
      assert.equal(reviewer.adapterId, 'codex');
      assert.equal(reviewer.enabled, true);

      const pm = rosterService.getAgent('preset_product_strategist');
      assert.equal(pm.monogram, 'PM');
      assert.equal(pm.domain, 'office');
      assert.equal(pm.canDelegate, false);

      // User modifies planner displayName and builtin skill SKILL.md
      rosterService.updateAgent('preset_main_planner', {
        displayName: 'Custom Chief Architect',
        model: 'o3',
      });
      skillService.updateSkill('builtin_skill_grilling', {
        contentMarkdown: '---\nname: grilling\ndescription: My custom grilling\n---\n# Custom\n',
      });

      const reinit = await initializer.initialize(doctor);
      assert.equal(reinit.initialized, false);
      assert.deepEqual(reinit.updatedAgentIds, []);
      assert.equal(reinit.skippedAgentIds.length, 7);

      const plannerAfter = rosterService.getAgent('preset_main_planner');
      assert.equal(plannerAfter.displayName, 'Custom Chief Architect');
      assert.equal(plannerAfter.model, 'o3');

      const grillingAfter = skillService.getSkillDetail('builtin_skill_grilling');
      assert.match(grillingAfter.contentMarkdown, /# Custom/);
    });

    it('diversifies builtin preset bindings across usable engines instead of binding every role to one brand', async () => {
      const doctor = makeDoctorReport([
        {
          adapterId: 'claude-code',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['claude-sonnet-4-5'],
        },
        {
          adapterId: 'codex',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['gpt-5'],
        },
        {
          adapterId: 'opencode',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['opencode-default'],
        },
        {
          adapterId: 'pi',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['pi-default'],
        },
      ]);
      await initializer.initialize(doctor);
      const agents = rosterService.listAgents().filter((a) => a.isBuiltinPreset);
      assert.equal(agents.length, 7);
      const counts = new Map<string, number>();
      for (const agent of agents) {
        assert.equal(agent.enabled, true, agent.id);
        counts.set(agent.adapterId, (counts.get(agent.adapterId) ?? 0) + 1);
      }
      assert.ok(
        counts.size >= 3,
        `expected >=3 distinct engines across presets, got ${JSON.stringify([...counts])}`,
      );
      assert.ok(
        Math.max(...counts.values()) <= 2,
        `expected balanced spread, got ${JSON.stringify([...counts])}`,
      );
      const planner = rosterService.getAgent('preset_main_planner');
      assert.ok(['claude-code', 'codex', 'opencode'].includes(planner.adapterId));
      assert.equal(planner.enabled, true);
    });

    it('rebinds builtin presets away from a quota-blocked engine while preserving user-edited metadata', async () => {
      const doctor = makeDoctorReport([
        {
          adapterId: 'claude-code',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['claude-sonnet-4-5'],
        },
        {
          adapterId: 'codex',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['gpt-5'],
        },
        {
          adapterId: 'opencode',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['opencode-default'],
        },
        {
          adapterId: 'pi',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['pi-default'],
        },
      ]);
      await initializer.initialize(doctor);
      const codexBound = rosterService
        .listAgents()
        .find((a) => a.isBuiltinPreset && a.adapterId === 'codex');
      assert.ok(codexBound !== undefined);
      rosterService.updateAgent(codexBound!.id, {
        displayName: 'My Custom Name',
        enabled: true,
      });

      const blockedDoctor = makeDoctorReport([
        {
          adapterId: 'claude-code',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['claude-sonnet-4-5'],
        },
        {
          adapterId: 'codex',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['gpt-5'],
          quotaBlocked: true,
        },
        {
          adapterId: 'opencode',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['opencode-default'],
        },
        {
          adapterId: 'pi',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['pi-default'],
        },
      ]);
      const rebound = await initializer.rebindDisabledPresets(blockedDoctor);
      assert.ok(rebound.updatedAgentIds.includes(codexBound!.id));
      for (const agent of rosterService.listAgents().filter((a) => a.isBuiltinPreset)) {
        assert.notEqual(agent.adapterId, 'codex', `${agent.id} must move off quota-blocked codex`);
      }
      const updated = rosterService.getAgent(codexBound!.id);
      assert.equal(updated.displayName, 'My Custom Name');
      assert.equal(updated.enabled, true);
    });

    it('does not churn existing bindings when no engine is usable or when the current engine probe is auth_unknown', async () => {
      const allUsable = makeDoctorReport([
        { adapterId: 'claude-code', installed: true, authStatus: 'authenticated' },
        { adapterId: 'codex', installed: true, authStatus: 'authenticated' },
        { adapterId: 'opencode', installed: true, authStatus: 'authenticated' },
        { adapterId: 'pi', installed: true, authStatus: 'authenticated' },
      ]);
      await initializer.initialize(allUsable);
      rosterService.updateAgent('preset_architect', {
        adapterId: 'codex',
        model: 'custom-architect-model',
      });

      const allInstalledNoneUsable = makeDoctorReport([
        { adapterId: 'claude-code', installed: true, authStatus: 'unknown' },
        { adapterId: 'codex', installed: true, authStatus: 'authenticated', quotaBlocked: true },
        { adapterId: 'opencode', installed: true, authStatus: 'unauthenticated' },
        { adapterId: 'pi', installed: true, authStatus: 'unauthenticated' },
      ]);
      const noUsableRebind = await initializer.rebindDisabledPresets(allInstalledNoneUsable);
      assert.equal(noUsableRebind.updatedAgentIds.includes('preset_architect'), false);
      assert.equal(rosterService.getAgent('preset_architect').adapterId, 'codex');
      assert.equal(rosterService.getAgent('preset_architect').model, 'custom-architect-model');

      rosterService.updateAgent('preset_architect', {
        adapterId: 'claude-code',
        model: 'custom-claude-model',
      });
      const authUnknownWithReadyAlternative = makeDoctorReport([
        { adapterId: 'claude-code', installed: true, authStatus: 'unknown' },
        { adapterId: 'codex', installed: true, authStatus: 'authenticated' },
        { adapterId: 'opencode', installed: false, authStatus: 'unknown' },
        { adapterId: 'pi', installed: false, authStatus: 'unknown' },
      ]);
      const unknownRebind = await initializer.rebindDisabledPresets(
        authUnknownWithReadyAlternative,
      );
      assert.equal(unknownRebind.updatedAgentIds.includes('preset_architect'), false);
      assert.equal(rosterService.getAgent('preset_architect').adapterId, 'claude-code');
      assert.equal(rosterService.getAgent('preset_architect').model, 'custom-claude-model');
    });

    it('leaves disabled builtin presets untouched when zero engines are usable', async () => {
      const codexOnly = makeDoctorReport([
        { adapterId: 'claude-code', installed: true, authStatus: 'unauthenticated' },
        {
          adapterId: 'codex',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['gpt-5'],
        },
        { adapterId: 'opencode', installed: false, authStatus: 'unknown' },
        { adapterId: 'pi', installed: false, authStatus: 'unknown' },
      ]);
      await initializer.initialize(codexOnly);
      rosterService.updateAgent('preset_architect', {
        adapterId: 'codex',
        model: 'custom-disabled-model',
        enabled: false,
      });
      const allInstalledNoneUsable = makeDoctorReport([
        { adapterId: 'claude-code', installed: true, authStatus: 'unauthenticated' },
        { adapterId: 'codex', installed: true, authStatus: 'authenticated', quotaBlocked: true },
        { adapterId: 'opencode', installed: true, authStatus: 'unknown' },
        { adapterId: 'pi', installed: true, authStatus: 'unauthenticated' },
      ]);
      const rebound = await initializer.rebindDisabledPresets(allInstalledNoneUsable);
      assert.equal(rebound.updatedAgentIds.includes('preset_architect'), false);
      const after = rosterService.getAgent('preset_architect');
      assert.equal(after.enabled, false);
      assert.equal(after.adapterId, 'codex');
      assert.equal(after.model, 'custom-disabled-model');
    });

    it('never falls back to an unusable installed engine when another engine is usable, and preserves model when re-enabling the same adapter', async () => {
      const partialDoctor = makeDoctorReport([
        { adapterId: 'claude-code', installed: true, authStatus: 'unauthenticated' },
        { adapterId: 'codex', installed: true, authStatus: 'authenticated', quotaBlocked: true },
        { adapterId: 'opencode', installed: false, authStatus: 'unknown' },
        { adapterId: 'pi', installed: true, authStatus: 'authenticated' },
      ]);
      const fallback = resolvePresetAdapterBinding(['codex', 'claude-code'], partialDoctor, false);
      assert.equal(fallback.enabled, false);
      assert.equal(fallback.adapterId, 'codex');

      const allFourUsable = makeDoctorReport([
        { adapterId: 'claude-code', installed: true, authStatus: 'authenticated' },
        { adapterId: 'codex', installed: true, authStatus: 'authenticated' },
        { adapterId: 'opencode', installed: true, authStatus: 'authenticated' },
        { adapterId: 'pi', installed: true, authStatus: 'authenticated' },
      ]);
      const plannerUsage = new Map<AdapterId, number>([
        ['pi', 0],
        ['claude-code', 5],
        ['codex', 4],
        ['opencode', 3],
      ]);
      const plannerBinding = resolvePresetAdapterBinding(
        BUILTIN_ROSTER_PRESETS[0]!.preferredAdapters,
        allFourUsable,
        true,
        plannerUsage,
      );
      assert.equal(plannerBinding.enabled, true);
      assert.notEqual(plannerBinding.adapterId, 'pi');
      assert.equal(plannerBinding.adapterId, 'opencode');

      const codexOnly = makeDoctorReport([
        { adapterId: 'claude-code', installed: true, authStatus: 'unauthenticated' },
        {
          adapterId: 'codex',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['gpt-5'],
        },
        { adapterId: 'opencode', installed: false, authStatus: 'unknown' },
        { adapterId: 'pi', installed: false, authStatus: 'unknown' },
      ]);
      await initializer.initialize(codexOnly);
      const backend = rosterService.getAgent('preset_backend_executor');
      assert.equal(backend.adapterId, 'codex');
      rosterService.updateAgent(backend.id, { model: 'user-chosen-model', enabled: false });
      const rebound = await initializer.rebindDisabledPresets(codexOnly);
      assert.ok(rebound.updatedAgentIds.includes(backend.id));
      const after = rosterService.getAgent(backend.id);
      assert.equal(after.enabled, true);
      assert.equal(after.adapterId, 'codex');
      assert.equal(after.model, 'user-chosen-model');
    });

    it('recovers disabled presets on restart after interrupted first boot, emits live events, and respects later manual disables', async () => {
      // Boot 1: initializeOnStartup(null) seeds all 7 presets disabled and writes v1/v4 markers,
      // then exits before startup doctor scan completes.
      const boot1 = await initializer.initializeOnStartup(null);
      assert.equal(boot1.createdAgentIds.length, 7);
      assert.equal(
        rosterService.listAgents().every((a) => !a.enabled),
        true,
      );

      // Boot 2: markers already exist so initializeOnStartup(null) creates 0 agents,
      // yet rebindStartupPresets recovers all untouched disabled presets and publishes events.
      const boot2 = await initializer.initializeOnStartup(null);
      assert.deepEqual(boot2.createdAgentIds, []);
      const readyDoctor = makeDoctorReport([
        {
          adapterId: 'codex',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['gpt-5'],
        },
        {
          adapterId: 'claude-code',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['claude-sonnet-4-5'],
        },
      ]);
      const seqBefore = eventBus.getLatestSeqId();
      const recovered = await initializer.rebindStartupPresets(readyDoctor, {
        createdAgentIds: boot2.createdAgentIds,
        emitEvents: true,
      });
      assert.equal(recovered.updatedAgentIds.length, 7);
      assert.equal(
        rosterService.listAgents().every((a) => a.enabled),
        true,
      );
      const emittedTypes = eventBus.listEventsAfter(seqBefore).events.map((e) => e.event_type);
      assert.equal(emittedTypes.includes('roster_agent.updated'), true);
      assert.equal(emittedTypes.includes('presets.initialized'), true);

      // Boot 3: user manually disables a preset -> startup rebind marker exists, so manual disable sticks.
      rosterService.updateAgent('preset_architect', { enabled: false }, { emitEvents: false });
      const boot3 = await initializer.initializeOnStartup(null);
      const boot3Rebind = await initializer.rebindStartupPresets(readyDoctor, {
        createdAgentIds: boot3.createdAgentIds,
        emitEvents: true,
      });
      assert.deepEqual(boot3Rebind.updatedAgentIds, []);
      assert.equal(rosterService.getAgent('preset_architect').enabled, false);
    });

    it('serializes concurrent initializeOnStartup and rebindStartupPresets without prematurely writing rebound marker', async () => {
      const readyDoctor = makeDoctorReport([
        {
          adapterId: 'codex',
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['gpt-5'],
        },
      ]);

      // Invoke both concurrently without awaiting initializeOnStartup first
      const [seedRes, rebindRes] = await Promise.all([
        initializer.initializeOnStartup(null),
        initializer.rebindStartupPresets(readyDoctor, {
          createdAgentIds: [],
          emitEvents: true,
        }),
      ]);

      assert.equal(seedRes.createdAgentIds.length, 7);
      assert.equal(rebindRes.updatedAgentIds.length, 7);
      assert.equal(
        rosterService.listAgents().every((a) => a.enabled),
        true,
      );
    });
  });
});
