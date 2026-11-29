import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  type DoctorReport,
  EventEnvelopeSchema,
  M3DomainEventSchema,
  MAX_MEMORY_MARKDOWN_BYTES,
  RoomTemplateSchema,
} from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import {
  ensureStateDirectories,
  isPosixPlatform,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  resolveSkillDir,
  resolveSkillMdPath,
  resolveStatePaths,
  type StatePaths,
} from '../config/index.js';
import { SqliteStore } from '../db/index.js';
import {
  BUILTIN_ROOM_TEMPLATES,
  BUILTIN_ROSTER_PRESETS,
  BUILTIN_SKILL_SPECS,
  DaemonServiceError,
  getDefaultSkillScanRoots,
  PRESETS_INITIALIZED_MARKER_FILENAME,
  PresetInitializer,
  RosterService,
  SkillService,
  formatSkillMarkdown,
  parseSkillFrontmatter,
} from './index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
      capabilities: {
        interactiveApproval: a.adapterId !== 'pi',
        mcpStreamableHttp: true,
        mcpStdio: true,
        persistentProcess: true,
      },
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
      fs.symlinkSync(outsideSkill, path.join(homeDir, '.opencode', 'skills', 'sym-skill'));

      // 4. Nested symlink escape inside skill dir
      const escapeSkill = path.join(homeDir, '.config', 'opencode', 'skills', 'escape-skill');
      fs.mkdirSync(escapeSkill, { recursive: true });
      fs.writeFileSync(path.join(escapeSkill, 'SKILL.md'), '---\nname: escape-skill\n---\n# Esc\n');
      const outsideSecret = path.join(rootDir, 'outside-secret.txt');
      fs.writeFileSync(outsideSecret, 'TOP SECRET');
      fs.symlinkSync(outsideSecret, path.join(escapeSkill, 'leak.txt'));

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
      // Intra-root symlink to a regular file -> safely dereferenced into a 0600 regular file
      fs.symlinkSync(
        path.join(validDir, 'helpers', 'template.txt'),
        path.join(validDir, 'alias.txt'),
      );

      // Bad skill with escaping symlink
      const badDir = path.join(homeDir, '.claude', 'skills', 'bad-escape');
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, 'SKILL.md'), '---\nname: bad-escape\n---\n# Bad\n');
      const outsideFile = path.join(rootDir, 'secret.txt');
      fs.writeFileSync(outsideFile, 'nope');
      fs.symlinkSync(outsideFile, path.join(badDir, 'leak.txt'));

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
      const aliasCopy = path.join(managedDir, 'alias.txt');
      assert.equal(fs.lstatSync(aliasCopy).isSymbolicLink(), false);
      assert.equal(fs.lstatSync(aliasCopy).isFile(), true);
      assert.equal(fs.readFileSync(aliasCopy, 'utf8'), 'hello template\n');
      if (isPosixPlatform()) {
        assert.equal(getPosixMode(managedDir), PRIVATE_DIR_MODE);
        assert.equal(getPosixMode(aliasCopy), PRIVATE_FILE_MODE);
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
      assert.equal(entries.some((e) => e.startsWith('.import.')), false);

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
        statePaths,
        rosterRepo: store.repos.rosterAgents,
        skillsRepo: store.repos.skillsIndex,
        eventBus,
        now: fixedNow,
      });
      initializer = new PresetInitializer({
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

    it('exposes 3 valid GroupRoom templates and expected builtin skill/agent specs', () => {
      assert.equal(BUILTIN_SKILL_SPECS.length, 3);
      assert.equal(BUILTIN_ROSTER_PRESETS.length, 5);
      assert.equal(BUILTIN_ROOM_TEMPLATES.length, 3);

      const templates = initializer.getRoomTemplates();
      assert.deepEqual(
        templates.map((t) => [t.id, t.roomMode, t.maxAutoTurns]),
        [
          ['tpl_tech_proposal_review', 'consensus', 5],
          ['tpl_red_blue_debate', 'debate', 6],
          ['tpl_free_roundtable', 'roleplay', 5],
        ],
      );
      for (const tpl of templates) {
        RoomTemplateSchema.parse(tpl);
      }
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
      assert.deepEqual(
        firstBoot.createdSkillIds.slice().sort(),
        ['builtin_skill_code_review', 'builtin_skill_grilling', 'builtin_skill_tdd'],
      );
      assert.equal(firstBoot.createdAgentIds.length, 5);
      assert.equal(firstBoot.updatedAgentIds.length, 0);
      assert.equal(firstBoot.agents.length, 5);
      for (const agent of firstBoot.agents) {
        assert.equal(agent.isBuiltinPreset, true);
        assert.equal(agent.enabled, false);
        assert.equal(agent.model, null);
      }

      // Critical Wave 1 invariant: boot initialization emits ZERO EventBus events
      assert.equal(eventBus.getLatestSeqId(), 0);
      assert.equal(eventBus.listEventsAfter(0).events.length, 0);

      // Marker file exists with 0600 mode
      const markerPath = path.join(statePaths.stateDir, PRESETS_INITIALIZED_MARKER_FILENAME);
      assert.equal(fs.existsSync(markerPath), true);
      if (isPosixPlatform()) {
        assert.equal(getPosixMode(markerPath), PRIVATE_FILE_MODE);
      }

      // User deletes one preset agent; subsequent startup MUST NOT resurrect it or emit events
      rosterService.deleteAgent('preset_test_expert', { emitEvents: false });
      const secondBoot = await initializer.initializeOnStartup(zeroDoctor);
      assert.equal(secondBoot.initialized, false);
      assert.equal(secondBoot.createdSkillIds.length, 0);
      assert.equal(secondBoot.createdAgentIds.length, 0);
      assert.equal(rosterService.listAgents().length, 4);
      assert.equal(eventBus.getLatestSeqId(), 0);

      // Explicit initialize() restores ONLY the missing preset and publishes events
      const explicitInit = await initializer.initialize(zeroDoctor);
      assert.equal(explicitInit.initialized, true);
      assert.deepEqual(explicitInit.createdAgentIds, ['preset_test_expert']);
      assert.equal(explicitInit.updatedAgentIds.length, 0);
      assert.equal(explicitInit.skippedAgentIds.length, 4);

      const events = eventBus.listEventsAfter(0).events;
      assert.deepEqual(
        events.map((e) => e.event_type),
        ['roster_agent.created', 'presets.initialized'],
      );
      for (const env of events) {
        M3DomainEventSchema.parse({ event_type: env.event_type, payload: env.payload });
      }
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
      assert.equal(resA.createdAgentIds.length, 5);
      assert.equal(resB.initialized, false);
      assert.equal(resB.createdAgentIds.length, 0);

      // Main Planner prefers ['claude-code', 'codex', ...]; since codex is authenticated while claude-code is unauthenticated, Tier 1 picks codex!
      const planner = rosterService.getAgent('preset_main_planner');
      assert.equal(planner.adapterId, 'codex');
      assert.equal(planner.model, 'gpt-5');
      assert.equal(planner.enabled, true);

      // Test Expert prefers ['pi', ...]; pi is installed & authenticated
      const testExpert = rosterService.getAgent('preset_test_expert');
      assert.equal(testExpert.adapterId, 'pi');
      assert.equal(testExpert.enabled, true);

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
      assert.equal(reinit.skippedAgentIds.length, 5);

      const plannerAfter = rosterService.getAgent('preset_main_planner');
      assert.equal(plannerAfter.displayName, 'Custom Chief Architect');
      assert.equal(plannerAfter.model, 'o3');

      const grillingAfter = skillService.getSkillDetail('builtin_skill_grilling');
      assert.match(grillingAfter.contentMarkdown, /# Custom/);
    });
  });
});
