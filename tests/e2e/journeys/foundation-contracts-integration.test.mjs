import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  CLI_BIN,
  FAKE_BINS,
  REMOVED_LEGACY_FILES,
  REPO_ROOT,
  SHARED_DIST_INDEX,
  SUBREAPER_SCRIPT,
  runCli,
  runSharedContractProbe,
} from '../harness/index.mjs';

const PNPM_CMD = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const PNPM_SPAWN_OPTS = process.platform === 'win32' ? { shell: true } : {};

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));
}

describe('[T2] Boundary, Negative & Guardrail Tests for Foundation & Shared (F1-F3)', () => {
  describe('[T2][F1] Legacy Removal, Gitignore & Package Boundary Guards', () => {
    it('[T2][F1] F1-T2-01: deletes all 10 root legacy Python/installer files while keeping subreaper-wrapper.py', () => {
      const gitFilesRes = spawnSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' });
      assert.equal(gitFilesRes.status, 0);
      const trackedSet = new Set(
        gitFilesRes.stdout
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
      );

      for (const legacyFile of REMOVED_LEGACY_FILES) {
        assert.equal(
          fs.existsSync(path.join(REPO_ROOT, legacyFile)),
          false,
          `Legacy v1 file must be deleted from disk: ${legacyFile}`,
        );
        assert.equal(
          trackedSet.has(legacyFile),
          false,
          `Legacy v1 file must not remain tracked in git ls-files: ${legacyFile}`,
        );
      }

      // Ambiguity Guard #1: zero *.py at repo root, while packages/daemon/scripts/subreaper-wrapper.py exists
      const rootPyFiles = fs.readdirSync(REPO_ROOT).filter((name) => name.endsWith('.py'));
      assert.deepEqual(
        rootPyFiles,
        [],
        `Unexpected *.py files at repo root: ${rootPyFiles.join(', ')}`,
      );
      assert.equal(
        fs.existsSync(SUBREAPER_SCRIPT),
        true,
        'packages/daemon/scripts/subreaper-wrapper.py must exist for Linux Tier 2 supervision',
      );
    });

    it('[T2][F1] F1-T2-02: ignores .agents/teamwork/ and .nyc_output/ in .gitignore while keeping .agents/environment.json tracked', () => {
      const ignoreRes = spawnSync(
        'git',
        ['check-ignore', '-q', '.agents/teamwork/ORIGINAL_REQUEST.md'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      assert.equal(ignoreRes.status, 0, '.gitignore must ignore .agents/teamwork/ state files');

      const nycIgnoreRes = spawnSync('git', ['check-ignore', '-q', '.nyc_output/probe.json'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.equal(
        nycIgnoreRes.status,
        0,
        '.gitignore must ignore .nyc_output/ coverage artifacts',
      );

      const teamworkStatus = spawnSync('git', ['status', '--porcelain', '.agents/teamwork'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.equal(teamworkStatus.status, 0);
      assert.equal(teamworkStatus.stdout.trim(), '');

      const envTracked = spawnSync(
        'git',
        ['ls-files', '--error-unmatch', '.agents/environment.json'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      assert.equal(
        envTracked.status,
        0,
        '.agents/environment.json must NOT be ignored by overly broad .agents/* pattern',
      );
    });

    it('[T2][F1] F1-T2-03: leaves zero dangling legacy v1 script references in CI, environment.json, or package.json', () => {
      const targets = [
        '.github/workflows/ci.yml',
        '.agents/environment.json',
        'package.json',
        'packages/contracts/package.json',
        'packages/daemon/package.json',
        'packages/web/package.json',
      ];
      const bannedTokens = [
        'install.sh',
        'install.ps1',
        'delegate.py',
        'adapters.py',
        'quota.py',
        'runner.py',
        'smoke_test.py',
        'test_pi.py',
      ];

      for (const rel of targets) {
        const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
        for (const token of bannedTokens) {
          assert.equal(
            content.includes(token),
            false,
            `Found dangling legacy v1 reference "${token}" inside ${rel}`,
          );
        }
      }
    });

    it('[T2][F1] F1-T2-04: enforces unidirectional workspace dependency graph (shared <- daemon/web, web -/-> daemon)', () => {
      const sharedPkg = readJson('packages/contracts/package.json');
      const webPkg = readJson('packages/web/package.json');

      const sharedAllDeps = {
        ...(sharedPkg.dependencies || {}),
        ...(sharedPkg.devDependencies || {}),
        ...(sharedPkg.peerDependencies || {}),
      };
      assert.equal(Boolean(sharedAllDeps['@agent-delegate/daemon']), false);
      assert.equal(Boolean(sharedAllDeps['@agent-delegate/web']), false);

      const webAllDeps = {
        ...(webPkg.dependencies || {}),
        ...(webPkg.devDependencies || {}),
        ...(webPkg.peerDependencies || {}),
      };
      assert.equal(
        Boolean(webAllDeps['@agent-delegate/daemon']),
        false,
        '@agent-delegate/web must not depend on @agent-delegate/daemon',
      );
    });

    it('[T2][F1] F1-T2-05: preserves LF line endings and executable permissions (+x) on CLI, subreaper, and fake-* shims', () => {
      const gitattributes = fs.readFileSync(path.join(REPO_ROOT, '.gitattributes'), 'utf8');
      assert.match(gitattributes, /eol=lf/);

      const executables = [
        CLI_BIN,
        SUBREAPER_SCRIPT,
        FAKE_BINS.claude,
        FAKE_BINS.codex,
        FAKE_BINS.opencode,
        FAKE_BINS.pi,
      ];

      for (const execFile of executables) {
        const rel = path.relative(REPO_ROOT, execFile);
        assert.equal(fs.existsSync(execFile), true, `Expected executable file to exist: ${rel}`);
        const raw = fs.readFileSync(execFile);
        assert.equal(
          raw.includes(Buffer.from('\r\n')),
          false,
          `CRLF (\\r\\n) forbidden in executable shim ${rel}`,
        );
        const firstLine = raw.subarray(0, 80).toString('utf8').split('\n')[0];
        assert.match(
          firstLine,
          /^#!\/usr\/bin\/env\s+(?:-S\s+)?(node|python3)\b/,
          `Valid shebang required on ${rel}`,
        );
        if (process.platform !== 'win32') {
          const stat = fs.statSync(execFile);
          assert.notEqual(
            stat.mode & 0o111,
            0,
            `Executable permission bit (+x) must be set on ${rel}`,
          );
        } else {
          const stageRes = spawnSync('git', ['ls-files', '--stage', rel.replace(/\\/g, '/')], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
          });
          assert.equal(stageRes.status, 0);
          assert.match(
            stageRes.stdout.trim(),
            /^100755\s+/,
            `Git index executable mode 100755 must be set on ${rel}`,
          );
        }
      }
    });

    it('[T2][F1] F1-T2-06: builds and typechecks Wave 1 @agent-delegate/web skeleton cleanly in isolation', () => {
      for (const script of ['typecheck', 'build']) {
        const res = spawnSync(PNPM_CMD, ['--filter', '@agent-delegate/web', script], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          timeout: 120_000,
          ...PNPM_SPAWN_OPTS,
        });
        assert.equal(
          res.status,
          0,
          `pnpm --filter @agent-delegate/web ${script} failed:\n${res.stderr || res.stdout}`,
        );
      }
    });
  });

  describe('[T2][F2] Native Toolchain, Binary Smuggling & Isomorphic Purity Audits', () => {
    it('[T2][F2] F2-T2-01: excludes C++ addon build toolchains from pnpm-lock.yaml and manifests', () => {
      const lockfile = fs.readFileSync(path.join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
      const bannedToolchains = [
        'node-gyp',
        'node-pre-gyp',
        '@mapbox/node-pre-gyp',
        'prebuild-install',
        'cmake-js',
        'node-addon-api',
      ];
      for (const pkgName of bannedToolchains) {
        const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?:^|\\s|['"/])${escaped}@\\d`, 'm');
        assert.equal(
          re.test(lockfile),
          false,
          `Forbidden native C++ toolchain "${pkgName}" resolved in pnpm-lock.yaml`,
        );
      }
    });

    it('[T2][F2] F2-T2-02: excludes heavy platform binary engines (better-sqlite3, prisma, node-pty, rolldown) from lockfile', () => {
      const lockfile = fs.readFileSync(path.join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
      const bannedEngines = [
        'better-sqlite3',
        'sqlite3',
        'prisma',
        '@prisma/client',
        '@prisma/engines',
        'node-pty',
        'sharp',
        'canvas',
        '@rolldown/binding-',
        'lightningcss-',
      ];
      for (const pkgName of bannedEngines) {
        const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?:^|\\s|['"/])${escaped}`, 'm');
        assert.equal(
          re.test(lockfile),
          false,
          `Forbidden native/platform binary package "${pkgName}" found in pnpm-lock.yaml`,
        );
      }
    });

    it('[T2][F2] F2-T2-03: contains zero compiled ELF, Mach-O, or PE binaries inside node_modules/.pnpm', () => {
      const pnpmStoreDir = path.join(REPO_ROOT, 'node_modules/.pnpm');
      assert.equal(fs.existsSync(pnpmStoreDir), true, 'node_modules/.pnpm must exist');

      const nativeBinaries = [];
      const checkMagic = (filePath) => {
        let fd;
        try {
          fd = fs.openSync(filePath, 'r');
          const hdr = Buffer.alloc(4);
          const n = fs.readSync(fd, hdr, 0, 4, 0);
          if (n < 4) return;
          // ELF: 0x7F 'E' 'L' 'F'
          if (hdr[0] === 0x7f && hdr[1] === 0x45 && hdr[2] === 0x4c && hdr[3] === 0x46) {
            nativeBinaries.push(path.relative(REPO_ROOT, filePath));
            return;
          }
          // Mach-O 64-bit / universal
          const magicBE = hdr.readUInt32BE(0);
          if (magicBE === 0xcffaedfe || magicBE === 0xfeedfacf || magicBE === 0xcafebabe) {
            nativeBinaries.push(path.relative(REPO_ROOT, filePath));
            return;
          }
          // Windows PE (.exe / .dll / .node)
          if (hdr[0] === 0x4d && hdr[1] === 0x5a && /\.(exe|dll|node)$/i.test(filePath)) {
            nativeBinaries.push(path.relative(REPO_ROOT, filePath));
          }
        } catch {
          // Ignore unreadable transient entries
        } finally {
          if (fd !== undefined) {
            try {
              fs.closeSync(fd);
            } catch {}
          }
        }
      };

      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (ent.isSymbolicLink()) continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(full);
          else if (ent.isFile()) checkMagic(full);
        }
      };
      walk(pnpmStoreDir);

      assert.deepEqual(
        nativeBinaries,
        [],
        `Smuggled compiled native binaries found inside node_modules/.pnpm: ${nativeBinaries.join(', ')}`,
      );
    });

    it('[T2][F2] F2-T2-04: emits zero ExperimentalWarning: SQLite on CLI --help stderr (via node and direct shebang)', async () => {
      const viaNode = await runCli(['--help']);
      assert.equal(viaNode.exitCode, 0, `--help exited ${viaNode.exitCode}: ${viaNode.stderr}`);
      assert.equal(
        viaNode.stderr,
        '',
        `Expected empty stderr on node agent-delegate.js --help, got: ${viaNode.stderr}`,
      );

      if (process.platform !== 'win32') {
        const viaShebang = await runCli(['--help'], { directExec: true });
        assert.equal(viaShebang.exitCode, 0, `direct shebang --help exited ${viaShebang.exitCode}`);
        assert.equal(
          viaShebang.stderr,
          '',
          `Expected empty stderr on ./agent-delegate.js --help, got: ${viaShebang.stderr}`,
        );
      } else {
        const cliHead = fs.readFileSync(CLI_BIN, 'utf8').split('\n', 1)[0];
        assert.equal(cliHead, '#!/usr/bin/env node');
      }
    });

    it('[T2][F2] F2-T2-05: prohibits any node:* or Node core module imports inside isomorphic @agent-delegate/contracts', () => {
      const scanTree = (dir) => {
        const hits = [];
        if (!fs.existsSync(dir)) return hits;
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            hits.push(...scanTree(full));
          } else if (
            ent.isFile() &&
            /\.(ts|js|mjs|cjs)$/.test(ent.name) &&
            !ent.name.includes('.test.')
          ) {
            const text = fs.readFileSync(full, 'utf8');
            if (
              /(?:from|import\s*\()\s*['"](?:node:|fs|path|child_process|crypto|http|net|os|sqlite)['"]/.test(
                text,
              )
            ) {
              hits.push(path.relative(REPO_ROOT, full));
            }
          }
        }
        return hits;
      };

      assert.deepEqual(scanTree(path.join(REPO_ROOT, 'packages/contracts/src')), []);
      assert.deepEqual(scanTree(path.join(REPO_ROOT, 'packages/contracts/dist')), []);

      const sharedUrl = pathToFileURL(SHARED_DIST_INDEX).href;
      const hookProbe = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import { registerHooks } from 'node:module';
          registerHooks({
            resolve(specifier, ctx, next) {
              if (specifier.startsWith('node:') || ['fs','path','crypto','child_process','os','http','net','sqlite'].includes(specifier)) {
                throw new Error('FORBIDDEN_NODE_BUILTIN_IN_SHARED:' + specifier);
              }
              return next(specifier, ctx);
            }
          });
          const mod = await import(${JSON.stringify(sharedUrl)});
          console.log(JSON.stringify({ exported: Object.keys(mod).length }));
          `,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      assert.equal(
        hookProbe.status,
        0,
        `@agent-delegate/contracts imported a Node built-in: ${hookProbe.stderr}`,
      );
    });

    it('[T2][F2] F2-T2-06: defines zero native compilation or remote binary download lifecycle hooks in package.json files', () => {
      const manifests = [
        'package.json',
        'packages/contracts/package.json',
        'packages/daemon/package.json',
        'packages/web/package.json',
      ];
      for (const rel of manifests) {
        const pkg = readJson(rel);
        const scripts = pkg.scripts || {};
        for (const hook of ['preinstall', 'install', 'postinstall']) {
          const val = String(scripts[hook] || '');
          assert.doesNotMatch(
            val,
            /\b(node-gyp|gyp|make|gcc|g\+\+|clang|cmake|curl|wget)\b/,
            `Forbidden native/download command in ${rel}#scripts.${hook}: "${val}"`,
          );
        }
      }
    });
  });

  describe('[T2][F3] @agent-delegate/contracts Negative Boundary & Isolation Validation', () => {
    it('[T2][F3] F3-T2-01: rejects invalid and legacy v1 enum literals with structured ZodError issues', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        const badCases = [
          ['AdapterId', ['deepseek', 'cursor', '', 'CLAUDE-CODE', 123]],
          ['TrustMode', ['bypass', 'yolo', 'default', '']],
          ['DefaultResponderMode', ['consensus', 'debate', '']],
          ['ToolCategory', ['write', 'shell', 'exec', '']],
          ['TurnFailureReason', ['timeout', 'crash', 'cancelled', '']],
          ['PermissionDecision', ['allow_always', 'accept', 'reject', '']],
          ['ProcessBackend', ['docker', 'nohup', 'tmux', '']],
        ];
        let rejected = 0;
        for (const [name, badValues] of badCases) {
          const found = resolveZodSchema(mod, [name]);
          if (!found) throw new Error('Missing schema ' + name);
          for (const bad of badValues) {
            const r = found.schema.safeParse(bad);
            if (r.success) throw new Error(name + ' falsely accepted invalid value: ' + JSON.stringify(bad));
            if (!Array.isArray(r.error?.issues) || r.error.issues.length === 0) {
              throw new Error(name + ' missing ZodError issues');
            }
            rejected += 1;
          }
        }
        console.log(JSON.stringify({ ok: true, rejected }));
      `);
      assert.equal(probe.status, 0, `F3-T2-01 failed:\n${probe.stderr || probe.stdout}`);
      assert.ok(probe.json?.rejected >= 28);
    });

    it('[T2][F3] F3-T2-02: rejects negative, floating-point, NaN, empty-filePath, or missing RawLogPointer on tool calls', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        const ptr = resolveZodSchema(mod, ['RawLogPointer']);
        const evt = resolveZodSchema(mod, ['CanonicalAgentEvent']);
        if (!ptr || !evt) throw new Error('Missing RawLogPointer or CanonicalAgentEvent');

        const badPointers = [
          { filePath: '/a/agent.jsonl', byteOffset: -1, byteLength: 10 },
          { filePath: '/a/agent.jsonl', byteOffset: 0, byteLength: -5 },
          { filePath: '/a/agent.jsonl', byteOffset: 3.14, byteLength: 10 },
          { filePath: '/a/agent.jsonl', byteOffset: Number.NaN, byteLength: 10 },
          { filePath: '', byteOffset: 0, byteLength: 10 },
        ];
        for (const bp of badPointers) {
          if (ptr.schema.safeParse(bp).success) {
            throw new Error('RawLogPointer falsely accepted ' + JSON.stringify(bp));
          }
        }

        const base = { runId: 'r1', sessionId: 's1', timestamp: '2026-11-26T09:00:00.000Z' };
        if (evt.schema.safeParse({
          ...base,
          type: 'tool_call_started',
          toolCallId: 'tc1',
          toolName: 'Read',
          category: 'read',
        }).success) {
          throw new Error('tool_call_started must require rawPointer');
        }
        if (evt.schema.safeParse({
          ...base,
          type: 'tool_call_finished',
          toolCallId: 'tc1',
          category: 'read',
          isError: false,
        }).success) {
          throw new Error('tool_call_finished must require rawPointer');
        }
        console.log(JSON.stringify({ ok: true }));
      `);
      assert.equal(probe.status, 0, `F3-T2-02 failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.ok, true);
    });

    it('[T2][F3] F3-T2-03: rejects CanonicalAgentEvent unknown discriminators and missing required fields', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        const evt = resolveZodSchema(mod, ['CanonicalAgentEvent']);
        if (!evt) throw new Error('Missing CanonicalAgentEvent');

        const base = { runId: 'r1', sessionId: 's1', timestamp: '2026-11-26T09:00:00.000Z' };
        const invalidEvents = [
          { ...base, type: 'turn_paused' },
          { type: 'text_delta', sessionId: 's1', timestamp: base.timestamp, delta: 'missing runId' },
          { type: 'text_delta', runId: 'r1', timestamp: base.timestamp, delta: 'missing sessionId' },
          { type: 'text_delta', runId: 'r1', sessionId: 's1', delta: 'missing timestamp' },
          { ...base, type: 'turn_completed' },
          { ...base, type: 'turn_failed', reason: 'error' },
          { ...base, type: 'turn_failed', message: 'missing reason' },
        ];
        for (const bad of invalidEvents) {
          if (evt.schema.safeParse(bad).success) {
            throw new Error('CanonicalAgentEvent falsely accepted: ' + JSON.stringify(bad));
          }
        }
        console.log(JSON.stringify({ ok: true, count: invalidEvents.length }));
      `);
      assert.equal(probe.status, 0, `F3-T2-03 failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.count, 7);
    });

    it('[T2][F3] F3-T2-04: rejects non-positive seq_id in EventEnvelope, negative after_seq, and empty auth tokens', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        const envSchema = resolveZodSchema(mod, ['EventEnvelope']);
        const clientSchema = resolveZodSchema(mod, ['WsClientFrame']);
        const serverSchema = resolveZodSchema(mod, ['WsServerFrame']);

        for (const badSeq of [0, -1, 1.5, Number.NaN, '1']) {
          const r = envSchema.schema.safeParse({
            seq_id: badSeq,
            event_type: 'agent.text_delta',
            workspace_id: null,
            channel_id: null,
            run_id: 'r1',
            created_at: '2026-11-26T09:00:00.000Z',
            payload: {},
          });
          if (r.success) throw new Error('EventEnvelope falsely accepted seq_id=' + String(badSeq));
        }

        const badClientFrames = [
          { type: 'subscribe', after_seq: -1 },
          { type: 'subscribe', after_seq: Number.NaN },
          { type: 'subscribe', after_seq: 2.5 },
          { type: 'auth', token: '' },
          { type: 'auth' },
          { type: 'unknown_client_cmd' },
        ];
        for (const f of badClientFrames) {
          if (clientSchema.schema.safeParse(f).success) {
            throw new Error('WsClientFrame falsely accepted ' + JSON.stringify(f));
          }
        }

        // EventEnvelope must reject omitted payload and impossible calendar dates (e.g., Feb 30)
        if (envSchema.schema.safeParse({
          seq_id: 1,
          event_type: 'agent.text_delta',
          workspace_id: null,
          channel_id: null,
          run_id: 'r1',
          created_at: '2026-11-26T09:00:00.000Z',
        }).success) {
          throw new Error('EventEnvelope falsely accepted omitted payload');
        }
        if (envSchema.schema.safeParse({
          seq_id: 1,
          event_type: 'agent.text_delta',
          workspace_id: null,
          channel_id: null,
          run_id: 'r1',
          created_at: '2026-02-30T09:00:00.000Z',
          payload: {},
        }).success) {
          throw new Error('EventEnvelope falsely accepted impossible calendar timestamp 2026-02-30');
        }

        if (serverSchema.schema.safeParse({ type: 'unknown_server_frame' }).success) {
          throw new Error('WsServerFrame falsely accepted unknown type');
        }
        if (serverSchema.schema.safeParse({
          type: 'replay_truncated',
          requested_after_seq: 1,
          earliest_seq_id: 20,
          latest_seq_id: 10,
        }).success) {
          throw new Error('WsServerFrame falsely accepted replay_truncated with earliest_seq_id > latest_seq_id');
        }
        console.log(JSON.stringify({ ok: true }));
      `);
      assert.equal(probe.status, 0, `F3-T2-04 failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.ok, true);
    });

    it('[T2][F3] F3-T2-05: rejects invalid Planner MCP review verdicts, empty plan titles, and negative logTailLines', () => {
      const probe = runSharedContractProbe(`
        const mod = await import(SHARED_ENTRY_URL);
        const findToolSchema = (toolName, aliases) => {
          const direct = resolveZodSchema(mod, aliases);
          if (direct) return direct.schema;
          for (const val of Object.values(mod)) {
            if (val && typeof val === 'object' && val[toolName]) {
              const entry = val[toolName];
              const s = entry.inputSchema || entry.parameters || entry.schema || entry;
              if (s && typeof s.safeParse === 'function') return s;
            }
          }
          return null;
        };

        const reviewSchema = findToolSchema('review_subtask', ['ReviewSubtaskInput', 'ReviewSubtaskParams', 'ReviewSubtask']);
        const proposeSchema = findToolSchema('propose_plan', ['ProposePlanInput', 'ProposePlanParams', 'ProposePlan']);
        const inspectSchema = findToolSchema('inspect_subtask', ['InspectSubtaskInput', 'InspectSubtaskParams', 'InspectSubtask']);
        if (!reviewSchema || !proposeSchema || !inspectSchema) {
          throw new Error('Missing Planner MCP schemas for negative validation');
        }

        if (reviewSchema.safeParse({ subtaskId: 'st-1', verdict: 'approve' }).success) {
          throw new Error('review_subtask falsely accepted invalid verdict "approve"');
        }
        if (proposeSchema.safeParse({ title: '', summary: 'x' }).success) {
          throw new Error('propose_plan falsely accepted empty title / missing subtasks');
        }
        if (inspectSchema.safeParse({ subtaskId: 'st-1', logTailLines: -10 }).success) {
          throw new Error('inspect_subtask falsely accepted negative logTailLines');
        }
        console.log(JSON.stringify({ ok: true }));
      `);
      assert.equal(probe.status, 0, `F3-T2-05 failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.ok, true);
    });

    it('[T2][F3] F3-T2-06: imports @agent-delegate/contracts with zero globalThis pollution or environment side effects', () => {
      const probe = runSharedContractProbe(`
        const savedUrl = SHARED_ENTRY_URL;
        process.env = {};
        const beforeGlobals = new Set(Reflect.ownKeys(globalThis));
        const mod = await import(savedUrl);
        const afterGlobals = Reflect.ownKeys(globalThis).filter((k) => !beforeGlobals.has(k));
        if (afterGlobals.length > 0) {
          throw new Error('Mutated globalThis keys: ' + afterGlobals.map(String).join(', '));
        }
        const adapter = resolveZodSchema(mod, ['AdapterId']);
        if (!adapter || !adapter.schema.safeParse('codex').success) {
          throw new Error('AdapterId validation failed under empty process.env');
        }
        console.log(JSON.stringify({ ok: true, leakedGlobals: afterGlobals.length }));
      `);
      assert.equal(probe.status, 0, `F3-T2-06 failed:\n${probe.stderr || probe.stdout}`);
      assert.equal(probe.json?.leakedGlobals, 0);
    });
  });
});
