import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  DAEMON_DIST_INDEX,
  FORBIDDEN_SPEC_LEGACY_TOKENS,
  LEGACY_V1_TAG,
  LEGACY_V1_TAG_COMMIT,
  PRESERVED_READONLY_FILES,
  REMOVED_PROCESS_FILES,
  REPO_ROOT,
  SHARED_DIST_DTS,
  SHARED_DIST_INDEX,
  WEB_DIST_INDEX,
  runSharedContractProbe,
} from '../harness/index.mjs';

const PNPM_CMD = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const PNPM_SPAWN_OPTS = process.platform === 'win32' ? { shell: true } : {};

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));
}

describe('[T1] Foundation, Zero node-gyp & Shared Zod Contracts (F1-F3)', () => {
  describe('[T1][F1] Pure pnpm Workspace Monorepo & Preservation', () => {
    it('[T1][F1] F1-T1-01: discovers workspace packages (@agent-delegate/shared, daemon, web, desktop)', () => {
      const wsYamlPath = path.join(REPO_ROOT, 'pnpm-workspace.yaml');
      assert.equal(fs.existsSync(wsYamlPath), true, 'pnpm-workspace.yaml must exist');
      const wsYaml = fs.readFileSync(wsYamlPath, 'utf8');
      assert.match(wsYaml, /packages/, 'pnpm-workspace.yaml must declare packages');

      const res = spawnSync(PNPM_CMD, ['-r', 'list', '--json', '--depth', '-1'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        ...PNPM_SPAWN_OPTS,
      });
      assert.equal(res.status, 0, `pnpm -r list failed: ${res.stderr}`);
      const list = JSON.parse(res.stdout);
      assert.ok(Array.isArray(list) && list.length >= 4, 'Expected workspace package list (>= 4 packages)');

      const byName = new Map(
        list.map((pkg) => [pkg.name, path.relative(REPO_ROOT, pkg.path).replace(/\\/g, '/')])
      );
      assert.equal(byName.get('@agent-delegate/shared'), 'packages/shared');
      assert.equal(byName.get('@agent-delegate/daemon'), 'packages/daemon');
      assert.equal(byName.get('@agent-delegate/web'), 'packages/web');
      assert.equal(byName.get('@agent-delegate/desktop'), 'packages/desktop');
    });

    it('[T1][F1] F1-T1-02: enforces Node >= 22.19 engine, TypeScript ~5.9.3 (<6.0.0), and strict tsconfig', () => {
      const rootPkg = readJson('package.json');
      assert.ok(rootPkg.engines?.node, 'root package.json must declare engines.node');
      assert.match(String(rootPkg.engines.node), />=\s*22\.19/);

      const tsSpec =
        rootPkg.devDependencies?.typescript ??
        rootPkg.dependencies?.typescript ??
        readJson('packages/shared/package.json').devDependencies?.typescript ??
        '';
      assert.match(String(tsSpec), /^~?5\.9\./, `Expected TypeScript ~5.9.x, got "${tsSpec}"`);

      const tscRes = spawnSync(PNPM_CMD, ['exec', 'tsc', '--version'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 20_000,
        ...PNPM_SPAWN_OPTS,
      });
      assert.equal(tscRes.status, 0, `pnpm exec tsc --version failed: ${tscRes.stderr}`);
      assert.match(tscRes.stdout.trim(), /^Version 5\.9\.\d+$/);

      const baseTsconfig = readJson('tsconfig.base.json');
      assert.equal(baseTsconfig.compilerOptions?.strict, true, 'tsconfig.base.json must set strict: true');
    });

    it('[T1][F1] F1-T1-03: executes canonical pnpm -r typecheck, build, and test pipeline cleanly', () => {
      for (const cmd of ['typecheck', 'build', 'test']) {
        const res = spawnSync(PNPM_CMD, ['-r', cmd], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          timeout: 180_000,
          ...PNPM_SPAWN_OPTS,
        });
        assert.equal(
          res.status,
          0,
          `pnpm -r ${cmd} failed (exit=${res.status}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
        );
      }

      assert.equal(fs.existsSync(SHARED_DIST_INDEX), true, 'packages/shared/dist/index.js must exist');
      assert.equal(fs.existsSync(SHARED_DIST_DTS), true, 'packages/shared/dist/index.d.ts must exist');
      assert.equal(fs.existsSync(DAEMON_DIST_INDEX), true, 'packages/daemon/dist/index.js must exist');
      assert.equal(fs.existsSync(WEB_DIST_INDEX), true, 'packages/web/dist/index.js must exist');
    });

    it('[T1][F1] F1-T1-04: preserves read-only ADR/GLOSSARY/.gitattributes hashes, aligns SPEC.md, removes process files, and verifies v1.0.0 tag when available', () => {
      const tagRes = spawnSync(
        'git',
        ['rev-parse', '--verify', '--quiet', `refs/tags/${LEGACY_V1_TAG}^{commit}`],
        { cwd: REPO_ROOT, encoding: 'utf8' }
      );
      if (tagRes.status === 0 && tagRes.stdout.trim().length > 0) {
        assert.equal(tagRes.stdout.trim(), LEGACY_V1_TAG_COMMIT);
        const archiveProbe = spawnSync('git', ['show', `${LEGACY_V1_TAG}:delegate.py`], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        });
        assert.equal(archiveProbe.status, 0, 'Archived delegate.py must remain retrievable from tag v1.0.0');
      } else {
        const isShallow = spawnSync('git', ['rev-parse', '--is-shallow-repository'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        }).stdout.trim();
        const tagList = spawnSync('git', ['tag', '-l'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        }).stdout.trim();
        assert.ok(
          isShallow === 'true' || tagList === '',
          `Missing refs/tags/${LEGACY_V1_TAG} in a non-shallow tagged repository`
        );
      }

      for (const { relPath, sha1 } of PRESERVED_READONLY_FILES) {
        const absPath = path.join(REPO_ROOT, relPath);
        assert.equal(fs.existsSync(absPath), true, `Read-only file missing: ${relPath}`);
        const hashRes = spawnSync('git', ['hash-object', relPath], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        });
        assert.equal(hashRes.status, 0);
        assert.equal(
          hashRes.stdout.trim(),
          sha1,
          `Read-only file ${relPath} was modified (expected blob ${sha1}, got ${hashRes.stdout.trim()})`
        );
      }

      const specPath = path.join(REPO_ROOT, 'SPEC.md');
      assert.equal(fs.existsSync(specPath), true, 'Missing required SPEC.md');
      const specText = fs.readFileSync(specPath, 'utf8');
      assert.ok(specText.trim().length > 0, 'SPEC.md must not be empty');
      for (const legacyToken of FORBIDDEN_SPEC_LEGACY_TOKENS) {
        assert.equal(
          specText.includes(legacyToken),
          false,
          `SPEC.md must not contain legacy wording "${legacyToken}"`
        );
      }

      for (const relPath of REMOVED_PROCESS_FILES) {
        assert.equal(
          fs.existsSync(path.join(REPO_ROOT, relPath)),
          false,
          `Removed process file must not exist on disk: ${relPath}`
        );
      }
    });

    it('[T1][F1] F1-T1-05: updates .agents/environment.json, .github/workflows/ci.yml, and README.md for v2 Monorepo', () => {
      const envJson = readJson('.agents/environment.json');
      assert.equal(typeof envJson, 'object');
      const envJsonStr = JSON.stringify(envJson);
      assert.match(envJsonStr, /pnpm/, '.agents/environment.json must invoke pnpm');

      const ciPath = path.join(REPO_ROOT, '.github/workflows/ci.yml');
      assert.equal(fs.existsSync(ciPath), true, '.github/workflows/ci.yml must exist');
      const ciYaml = fs.readFileSync(ciPath, 'utf8');
      assert.match(ciYaml, /pnpm/, 'ci.yml must configure pnpm');
      assert.match(ciYaml, /22/, 'ci.yml must target Node 22');
      assert.match(ciYaml, /build/, 'ci.yml must run build');
      assert.match(ciYaml, /test/, 'ci.yml must run test');

      const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
      assert.match(readme, /packages\/shared|@agent-delegate\/shared/);
      assert.match(readme, /packages\/daemon|@agent-delegate\/daemon/);
      assert.match(readme, /packages\/web|@agent-delegate\/web/);
    });

    it('[T1][F1] F1-T1-06: resolves @agent-delegate/shared via workspace:* from both daemon and web packages', () => {
      const daemonPkg = readJson('packages/daemon/package.json');
      const webPkg = readJson('packages/web/package.json');

      assert.equal(daemonPkg.dependencies?.['@agent-delegate/shared'], 'workspace:*');
      const webDep =
        webPkg.dependencies?.['@agent-delegate/shared'] ??
        webPkg.devDependencies?.['@agent-delegate/shared'];
      assert.equal(webDep, 'workspace:*');
      assert.equal(
        String(daemonPkg.bin?.['agent-delegate'] || '').replace(/^\.\//, ''),
        'bin/agent-delegate.js'
      );

      for (const pkgSubdir of ['packages/daemon', 'packages/web']) {
        const res = spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            "const m = await import('@agent-delegate/shared'); console.log(JSON.stringify({ keys: Object.keys(m).length }));",
          ],
          { cwd: path.join(REPO_ROOT, pkgSubdir), encoding: 'utf8', timeout: 10_000 }
        );
        assert.equal(res.status, 0, `Importing @agent-delegate/shared from ${pkgSubdir} failed: ${res.stderr}`);
        const parsed = JSON.parse(res.stdout.trim());
        assert.ok(parsed.keys > 0, `Expected non-empty exports from @agent-delegate/shared in ${pkgSubdir}`);
      }
    });
  });

  describe('[T1][F2] Zero node-gyp & Zero Native Engine Guardrail', () => {
    it('[T1][F2] F2-T1-01: locks down third-party install scripts via onlyBuiltDependencies: []', () => {
      // Ambiguity Guard #2: accept onlyBuiltDependencies: [] in pnpm-workspace.yaml and/or root package.json#pnpm
      const wsYaml = fs.readFileSync(path.join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8');
      const rootPkg = readJson('package.json');

      const yamlEmptyInline = /^\s*onlyBuiltDependencies\s*:\s*\[\s*\]\s*(?:#.*)?$/m.test(wsYaml);
      const yamlHasNonEmpty =
        /^\s*onlyBuiltDependencies\s*:/m.test(wsYaml) && !yamlEmptyInline;

      const pkgList = rootPkg.pnpm?.onlyBuiltDependencies;
      const pkgHasEmptyArray = Array.isArray(pkgList) && pkgList.length === 0;
      const pkgHasNonEmpty = Array.isArray(pkgList) && pkgList.length > 0;

      assert.equal(yamlHasNonEmpty, false, 'pnpm-workspace.yaml onlyBuiltDependencies must be empty []');
      assert.equal(pkgHasNonEmpty, false, 'package.json pnpm.onlyBuiltDependencies must be empty []');
      assert.equal(
        yamlEmptyInline || pkgHasEmptyArray,
        true,
        'onlyBuiltDependencies: [] must be configured in pnpm-workspace.yaml or root package.json#pnpm'
      );
    });

    it('[T1][F2] F2-T1-02: contains zero binding.gyp or *.node native addon files across packages/ and node_modules/', () => {
      const offenders = [];
      const walk = (dir) => {
        if (!fs.existsSync(dir)) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          const full = path.join(dir, ent.name);
          if (ent.isSymbolicLink()) continue;
          if (ent.isDirectory()) {
            walk(full);
          } else if (ent.isFile()) {
            if (ent.name === 'binding.gyp' || ent.name.endsWith('.node')) {
              offenders.push(path.relative(REPO_ROOT, full));
            }
          }
        }
      };

      walk(path.join(REPO_ROOT, 'packages'));
      walk(path.join(REPO_ROOT, 'node_modules'));
      assert.deepEqual(offenders, [], `Forbidden native addon files detected: ${offenders.join(', ')}`);
    });

    it('[T1][F2] F2-T1-03: uses built-in node:sqlite in @agent-delegate/daemon with zero external SQLite packages', () => {
      const daemonPkg = readJson('packages/daemon/package.json');
      const allDeps = {
        ...(daemonPkg.dependencies || {}),
        ...(daemonPkg.devDependencies || {}),
        ...(daemonPkg.optionalDependencies || {}),
      };
      for (const forbidden of ['better-sqlite3', 'sqlite3', 'libsql', '@libsql/client', 'sql.js']) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(allDeps, forbidden),
          false,
          `Forbidden external SQLite package "${forbidden}" in packages/daemon/package.json`
        );
      }

      const distDbDir = path.join(REPO_ROOT, 'packages/daemon/dist');
      assert.equal(fs.existsSync(distDbDir), true, 'packages/daemon/dist must exist');
      let foundNodeSqlite = false;
      const scanJs = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) scanJs(full);
          else if (ent.isFile() && ent.name.endsWith('.js')) {
            if (fs.readFileSync(full, 'utf8').includes('node:sqlite')) {
              foundNodeSqlite = true;
            }
          }
        }
      };
      scanJs(distDbDir);
      assert.equal(foundNodeSqlite, true, 'Compiled packages/daemon/dist/** must import built-in node:sqlite');
    });

    it('[T1][F2] F2-T1-04: resolves pure-JS ws without optional C++ bufferutil or utf-8-validate addons', () => {
      const probe = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import { createRequire } from 'node:module';
          const req = createRequire(import.meta.url);
          const wsPkg = req('ws/package.json');
          const missing = [];
          for (const addon of ['bufferutil', 'utf-8-validate']) {
            try { req.resolve(addon); } catch (e) { if (e.code === 'MODULE_NOT_FOUND') missing.push(addon); }
          }
          console.log(JSON.stringify({ wsVersion: wsPkg.version, missing }));
          `,
        ],
        { cwd: path.join(REPO_ROOT, 'packages/daemon'), encoding: 'utf8' }
      );
      assert.equal(probe.status, 0, `ws resolution probe failed: ${probe.stderr}`);
      const info = JSON.parse(probe.stdout.trim());
      assert.match(info.wsVersion, /^\d+\./);
      assert.deepEqual(info.missing, ['bufferutil', 'utf-8-validate']);
    });

    it('[T1][F2] F2-T1-05: uses built-in node:test (--test) across workspace package test scripts', () => {
      const sharedPkg = readJson('packages/shared/package.json');
      const daemonPkg = readJson('packages/daemon/package.json');

      const sharedTest = String(sharedPkg.scripts?.test || '');
      const daemonTest = String(daemonPkg.scripts?.test || '');
      assert.match(sharedTest, /--test|run-tests\.mjs/);
      assert.match(daemonTest, /--test|run-tests\.mjs/);

      if (sharedTest.includes('run-tests.mjs') || daemonTest.includes('run-tests.mjs')) {
        const runnerPath = path.join(REPO_ROOT, 'scripts/run-tests.mjs');
        assert.equal(fs.existsSync(runnerPath), true, 'scripts/run-tests.mjs must exist');
        const runnerSrc = fs.readFileSync(runnerPath, 'utf8');
        assert.match(runnerSrc, /'--test'|"--test"/, 'scripts/run-tests.mjs must invoke node --test');
      }

      for (const pkg of [sharedPkg, daemonPkg, readJson('package.json')]) {
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        for (const bannedRunner of ['jest', 'mocha', 'vitest']) {
          assert.equal(
            Object.prototype.hasOwnProperty.call(deps, bannedRunner),
            false,
            `Unexpected external test framework "${bannedRunner}"`
          );
        }
      }
    });

    it('[T1][F2] F2-T1-06: imports shared and daemon entrypoints cleanly when process.dlopen is trapped to throw', () => {
      const sharedUrl = pathToFileURL(SHARED_DIST_INDEX).href;
      const daemonUrl = pathToFileURL(DAEMON_DIST_INDEX).href;
      const res = spawnSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--input-type=module',
          '-e',
          `
          process.dlopen = () => { throw new Error('FORBIDDEN_DLOPEN_INVOKED'); };
          const s = await import(${JSON.stringify(sharedUrl)});
          const d = await import(${JSON.stringify(daemonUrl)});
          const { DatabaseSync } = await import('node:sqlite');
          const db = new DatabaseSync(':memory:');
          db.exec('CREATE TABLE t(x INT); INSERT INTO t VALUES (7);');
          const row = db.prepare('SELECT x FROM t').get();
          db.close();
          console.log(JSON.stringify({ sharedLoaded: Boolean(s), daemonLoaded: Boolean(d), x: row.x }));
          `,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 }
      );
      assert.equal(res.status, 0, `process.dlopen trap tripped: ${res.stderr}`);
      const out = JSON.parse(res.stdout.trim());
      assert.equal(out.sharedLoaded, true);
      assert.equal(out.daemonLoaded, true);
      assert.equal(out.x, 7);
    });
  });

  describe('[T1][F3] @agent-delegate/shared Zod Contracts (Subprocess Opaque-Box)', () => {
    it('[T1][F3] F3-T1-01: validates all 8 core enums, DriverCapabilities, and RawLogPointer schemas', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        const enumSpecs = [
          ['AdapterId', ['claude-code', 'codex', 'opencode', 'pi']],
          ['TrustMode', ['strict', 'sandbox_smart', 'full_trust']],
          ['RoomMode', ['consensus', 'debate', 'roleplay']],
          ['ToolCategory', ['read', 'edit', 'bash', 'search', 'mcp', 'other']],
          ['TurnFailureReason', ['rate_limited', 'aborted', 'error']],
          ['PermissionDecision', ['allow_once', 'allow_session', 'deny']],
          ['ProcessBackend', ['systemd', 'subreaper', 'process_group']],
          ['ProcessRunStatus', ['starting', 'running', 'stopping', 'completed', 'failed', 'stopped', 'timed_out']],
        ];
        const results = {};
        for (const [name, literals] of enumSpecs) {
          const found = resolveZodSchema(mod, [name]);
          if (!found) throw new Error('Missing schema for ' + name);
          for (const lit of literals) {
            const parsed = found.schema.safeParse(lit);
            if (!parsed.success) throw new Error(name + ' rejected valid literal ' + lit);
          }
          results[name] = literals.length;
        }
        const cap = resolveZodSchema(mod, ['DriverCapabilities']);
        if (!cap) throw new Error('Missing DriverCapabilities schema');
        if (!cap.schema.safeParse({
          interactiveApproval: true,
          mcpStreamableHttp: true,
          mcpStdio: true,
          persistentProcess: false,
        }).success) throw new Error('DriverCapabilities rejected valid payload');

        const ptr = resolveZodSchema(mod, ['RawLogPointer']);
        if (!ptr) throw new Error('Missing RawLogPointer schema');
        if (!ptr.schema.safeParse({
          filePath: '/state/logs/run-1/agent.jsonl',
          byteOffset: 0,
          byteLength: 128,
        }).success) throw new Error('RawLogPointer rejected valid payload');

        console.log(JSON.stringify({ ok: true, results }));
      `);
      assert.equal(probe.status, 0, `F3-T1-01 probe failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.ok, true);
      assert.equal(probe.json?.results?.AdapterId, 4);
      assert.equal(probe.json?.results?.ProcessRunStatus, 7);
    });

    it('[T1][F3] F3-T1-02: validates all 11 CanonicalAgentEvent discriminated-union variants', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        const found = resolveZodSchema(mod, ['CanonicalAgentEvent']);
        if (!found) throw new Error('Missing CanonicalAgentEvent schema');
        const base = {
          runId: 'run-001',
          sessionId: 'sess-001',
          timestamp: '2026-11-26T09:00:00.000Z',
        };
        const rawPointer = { filePath: '/state/logs/run-001/agent.jsonl', byteOffset: 64, byteLength: 96 };
        const variants = [
          { ...base, type: 'turn_started', adapterId: 'claude-code', nativeSessionId: 'native-1' },
          { ...base, type: 'text_delta', delta: 'Hello world' },
          { ...base, type: 'thinking_delta', delta: 'Analyzing repo...' },
          { ...base, type: 'tool_call_started', toolCallId: 'tc-1', toolName: 'Read', category: 'read', input: { path: 'a.ts' }, rawPointer },
          { ...base, type: 'tool_call_updated', toolCallId: 'tc-1', toolName: 'Read', category: 'read', outputDelta: 'line 1', rawPointer },
          { ...base, type: 'tool_call_finished', toolCallId: 'tc-1', toolName: 'Read', category: 'read', output: 'done', isError: false, rawPointer },
          { ...base, type: 'permission_requested', requestId: 'perm-1', toolName: 'Bash', category: 'bash', description: 'Run rm', targetPaths: ['a.ts'], command: 'rm a.ts' },
          { ...base, type: 'permission_resolved', requestId: 'perm-1', decision: 'allow_once', reason: 'Approved by user' },
          { ...base, type: 'usage_updated', inputTokens: 120, outputTokens: 45, cachedInputTokens: 20, reasoningTokens: 10, costUsd: 0.004 },
          { ...base, type: 'turn_completed', nativeSessionId: 'native-1', stopReason: 'end_turn', durationMs: 420 },
          { ...base, type: 'turn_failed', nativeSessionId: 'native-1', reason: 'rate_limited', message: '429 Too Many Requests', exitCode: 1 },
        ];
        for (const v of variants) {
          const res = found.schema.safeParse(v);
          if (!res.success) {
            throw new Error('Variant ' + v.type + ' failed validation: ' + JSON.stringify(res.error.issues));
          }
        }
        for (const reason of ['rate_limited', 'aborted', 'error']) {
          const r = found.schema.safeParse({ ...base, type: 'turn_failed', reason, message: 'err' });
          if (!r.success) throw new Error('turn_failed rejected reason ' + reason);
        }
        console.log(JSON.stringify({ ok: true, validatedCount: variants.length }));
      `);
      assert.equal(probe.status, 0, `F3-T1-02 probe failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.validatedCount, 11);
    });

    it('[T1][F3] F3-T1-03: exports and validates schemas covering all 17 GLOSSARY.md domain concepts', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        const now = '2026-11-26T09:00:00.000Z';

        function assertConceptResolved(conceptName, aliases) {
          const found = resolveZodSchema(mod, aliases);
          if (!found) {
            throw new Error('Missing GLOSSARY domain schema for ' + conceptName + ' (tried ' + aliases.join(', ') + ')');
          }
          const bogus = found.schema.safeParse({ __invalid_glossary_probe__: 12345 });
          // RoomMode is a string enum, all entity schemas must reject bogus object or invalid string
          const bogusPrim = found.schema.safeParse('___INVALID_ENUM_OR_ENTITY___');
          if (bogus.success && bogusPrim.success) {
            throw new Error('Schema ' + found.key + ' for ' + conceptName + ' accepted arbitrary invalid input');
          }
          return found.key;
        }

        const glossaryConcepts = [
          ['Workspace', ['Workspace']],
          ['RosterAgent', ['RosterAgent']],
          ['EphemeralAgent', ['EphemeralAgent', 'EphemeralAgentSpec']],
          ['Skill', ['Skill', 'SkillIndexItem', 'SkillsIndex', 'SkillRecord']],
          ['GroupRoom', ['GroupRoom', 'Channel']],
          ['RoomMode', ['RoomMode']],
          ['DirectorInstruction', ['DirectorInstruction', 'Message', 'ChannelMessage']],
          ['RequirementCard', ['RequirementCard']],
          ['Planner', ['Planner', 'PlannerConfig', 'PlannerAgent', 'PlannerSession']],
          ['PlannerChannel', ['PlannerChannel', 'Channel']],
          ['ExecutionPlan', ['ExecutionPlan']],
          ['Subtask', ['Subtask']],
          ['IntegrationWorktree', ['IntegrationWorktree', 'Worktree']],
          ['SubtaskWorktree', ['SubtaskWorktree', 'Worktree']],
          ['PermissionRequest', ['PermissionRequest', 'PermissionRequestRecord']],
          ['WorkspaceMemory', ['WorkspaceMemory']],
          ['AgentMemo', ['AgentMemo']],
        ];

        const resolvedMap = {};
        for (const [concept, aliases] of glossaryConcepts) {
          resolvedMap[concept] = assertConceptResolved(concept, aliases);
        }
        console.log(JSON.stringify({ ok: true, count: Object.keys(resolvedMap).length, resolvedMap }));
      `);
      assert.equal(probe.status, 0, `F3-T1-03 probe failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.count, 17);
    });

    it('[T1][F3] F3-T1-04: validates EventEnvelope, WsClientFrame (3 variants), and WsServerFrame (6 variants)', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        const envSchema = resolveZodSchema(mod, ['EventEnvelope']);
        const clientSchema = resolveZodSchema(mod, ['WsClientFrame']);
        const serverSchema = resolveZodSchema(mod, ['WsServerFrame']);
        if (!envSchema || !clientSchema || !serverSchema) {
          throw new Error('Missing EventEnvelope, WsClientFrame, or WsServerFrame schema');
        }

        const sampleEnvelope = {
          seq_id: 1,
          event_type: 'agent.text_delta',
          workspace_id: null,
          channel_id: null,
          run_id: 'run-1',
          created_at: '2026-11-26T09:00:00.000Z',
          payload: { type: 'text_delta', runId: 'run-1', sessionId: 's-1', timestamp: '2026-11-26T09:00:00.000Z', delta: 'ok' },
        };
        if (!envSchema.schema.safeParse(sampleEnvelope).success) {
          throw new Error('EventEnvelope rejected valid payload');
        }

        const clientFrames = [
          { type: 'auth', token: 'a'.repeat(64), after_seq: 0 },
          { type: 'subscribe', after_seq: 12 },
          { type: 'ping' },
        ];
        for (const cf of clientFrames) {
          if (!clientSchema.schema.safeParse(cf).success) {
            throw new Error('WsClientFrame rejected ' + JSON.stringify(cf));
          }
        }

        const serverFrames = [
          { type: 'authenticated', latest_seq_id: 0 },
          { type: 'event', event: sampleEnvelope },
          { type: 'replay_complete', through_seq_id: 1 },
          { type: 'replay_truncated', requested_after_seq: 2, earliest_seq_id: 10, latest_seq_id: 25 },
          { type: 'pong' },
          { type: 'error', code: 'BAD_CURSOR', message: 'Invalid cursor' },
        ];
        for (const sf of serverFrames) {
          if (!serverSchema.schema.safeParse(sf).success) {
            throw new Error('WsServerFrame rejected ' + JSON.stringify(sf));
          }
        }

        console.log(JSON.stringify({ ok: true, clientCount: clientFrames.length, serverCount: serverFrames.length }));
      `);
      assert.equal(probe.status, 0, `F3-T1-04 probe failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.clientCount, 3);
      assert.equal(probe.json?.serverCount, 6);
    });

    it('[T1][F3] F3-T1-05: exports DoctorReport, AdapterDoctorStatus, QuotaSnapshot, and Wave 1 REST DTO schemas', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        function resolveByNameOrWireShape(candidates, validSamples = [], invalidSample = { __malformed_dto__: true }) {
          const byName = resolveZodSchema(mod, candidates);
          if (byName) return byName;
          for (const [k, val] of Object.entries(mod)) {
            if (val && typeof val.safeParse === 'function') {
              const acceptsValid = validSamples.some((s) => val.safeParse(s).success);
              const rejectsInvalid = !val.safeParse(invalidSample).success && !val.safeParse('___INVALID___').success;
              if (acceptsValid && rejectsInvalid) {
                return { key: k, schema: val };
              }
            }
          }
          return null;
        }

        const requiredGroups = [
          ['DoctorReport', ['DoctorReport'], []],
          ['AdapterDoctorStatus', ['AdapterDoctorStatus', 'AdapterStatus', 'CliDoctorStatus'], []],
          ['QuotaSnapshot', ['QuotaSnapshot', 'CodexQuotaSnapshot', 'RateLimitSnapshot'], []],
          [
            'HealthResponse',
            ['HealthResponse', 'ApiHealthResponse', 'HealthStatus', 'GetHealthResponse'],
            [{ ok: true, pid: 100, version: '0.1.0', uptimeMs: 50, sqliteWal: true, supervisorBackend: 'subreaper', latestSeqId: 0 }],
          ],
          [
            'EventsResponse',
            ['EventsResponse', 'GetEventsResponse', 'EventsListResponse', 'EventListResponse', 'ListEventsResponse', 'EventsPageResponse', 'EventsQueryResponse', 'ApiEventsResponse'],
            [{ events: [], latestSeqId: 0 }],
          ],
          [
            'DriverRunDto',
            ['StartDriverRunRequest', 'CreateDriverRunRequest', 'DriverRunRequest', 'DriverTurnRequest', 'DriverRunResponse', 'DriverRun'],
            [{ adapterId: 'claude-code', prompt: 'hello', cwd: '/tmp' }],
          ],
          [
            'PermissionResolveDto',
            ['ResolvePermissionRequest', 'PermissionResolveRequest', 'PermissionRequestRecord', 'PermissionsResponse', 'ListPermissionsResponse'],
            [{ decision: 'allow_once' }, { requests: [] }],
          ],
        ];
        const foundKeys = {};
        for (const [label, candidates, validSamples] of requiredGroups) {
          const found = resolveByNameOrWireShape(candidates, validSamples);
          if (!found) {
            throw new Error('Missing shared contract schema for ' + label + ' (tried ' + candidates.join(', ') + ')');
          }
          if (found.schema.safeParse('___DEFINITELY_INVALID_DTO___').success) {
            throw new Error('DTO schema ' + found.key + ' accepted invalid string');
          }
          foundKeys[label] = found.key;
        }
        console.log(JSON.stringify({ ok: true, foundKeys }));
      `);
      assert.equal(probe.status, 0, `F3-T1-05 probe failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.ok, true);
      assert.equal(Object.keys(probe.json?.foundKeys || {}).length, 7);
    });

    it('[T1][F3] F3-T1-06: exports and validates all 6 Planner MCP tool schemas (SPEC.md §4.4)', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        const tools = [
          ['list_roster_agents', ['ListRosterAgentsInput', 'ListRosterAgentsParams', 'ListRosterAgents', 'list_roster_agents']],
          ['propose_plan', ['ProposePlanInput', 'ProposePlanParams', 'ProposePlan', 'propose_plan']],
          ['update_plan_dag', ['UpdatePlanDagInput', 'UpdatePlanDagParams', 'UpdatePlanDAGInput', 'UpdatePlanDag', 'update_plan_dag']],
          ['inspect_subtask', ['InspectSubtaskInput', 'InspectSubtaskParams', 'InspectSubtask', 'inspect_subtask']],
          ['review_subtask', ['ReviewSubtaskInput', 'ReviewSubtaskParams', 'ReviewSubtask', 'review_subtask']],
          ['submit_final_delivery', ['SubmitFinalDeliveryInput', 'SubmitFinalDeliveryParams', 'SubmitFinalDelivery', 'submit_final_delivery']],
        ];

        const matched = {};
        for (const [toolName, aliases] of tools) {
          let resolved = resolveZodSchema(mod, aliases);
          if (!resolved) {
            // Also check nested tool descriptor objects e.g. PLANNER_MCP_TOOLS[toolName].inputSchema
            for (const val of Object.values(mod)) {
              if (val && typeof val === 'object' && val[toolName]) {
                const entry = val[toolName];
                const schema = entry.inputSchema || entry.parameters || entry.schema || entry;
                if (schema && typeof schema.safeParse === 'function') {
                  resolved = { key: toolName, schema };
                  break;
                }
              }
            }
          }
          if (!resolved) {
            throw new Error('Missing Planner MCP tool schema for ' + toolName);
          }
          matched[toolName] = resolved.key;
        }

        // Validate review_subtask canonical verdicts ('accept_and_merge' | 'request_changes' | 'reassign')
        const reviewFound = resolveZodSchema(mod, ['ReviewSubtaskVerdict', 'ReviewVerdict']);
        if (reviewFound) {
          for (const v of ['accept_and_merge', 'request_changes', 'reassign']) {
            if (!reviewFound.schema.safeParse(v).success) {
              throw new Error('ReviewSubtaskVerdict rejected ' + v);
            }
          }
        }

        // Validate object-rooted MCP output schemas aligned with @modelcontextprotocol/sdk & Zod v4
        const reviewOutFound = resolveZodSchema(mod, ['ReviewSubtaskOutput']);
        if (reviewOutFound) {
          const rMerged = reviewOutFound.schema.safeParse({
            outcome: 'merged',
            subtaskId: 'st-1',
            subtaskStatus: 'merged',
            mergedCommit: 'abc1234',
            worktreeCleaned: true,
          });
          if (!rMerged.success) {
            throw new Error('ReviewSubtaskOutput rejected valid merged output: ' + JSON.stringify(rMerged.error.issues));
          }
        }
        const approveOutFound = resolveZodSchema(mod, ['ApproveToolOutput']);
        if (approveOutFound) {
          const rAllow = approveOutFound.schema.safeParse({
            behavior: 'allow',
            decision: 'allow_once',
          });
          if (!rAllow.success) {
            throw new Error('ApproveToolOutput rejected valid allow output: ' + JSON.stringify(rAllow.error.issues));
          }
        }

        console.log(JSON.stringify({ ok: true, matchedCount: Object.keys(matched).length, matched }));
      `);
      assert.equal(probe.status, 0, `F3-T1-06 probe failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.matchedCount, 6);
    });
  });
});
