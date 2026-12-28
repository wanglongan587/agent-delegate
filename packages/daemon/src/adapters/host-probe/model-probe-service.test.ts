import { defaultCommandProbeRunner } from './command-probe-runner.js';
import { HARNESS_DIR } from '@agent-delegate/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DriversModelsResponseSchema, type AdapterId } from '@agent-delegate/contracts';
import { ClaudeCodeDriver } from '../drivers/claude-code/claude-code-driver.js';
import { CodexDriver } from '../drivers/codex/codex-driver.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import { OpenCodeDriver } from '../drivers/opencode/opencode-driver.js';
import { PiDriver } from '../drivers/pi/pi-driver.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../sqlite/index.js';
import { SessionOverlay } from '../git-overlay/session-overlay.js';
import { ProcessSupervisor } from '../supervisor/index.js';
import { CodexQuotaClient } from './codex-quota-client.js';
import { DoctorService } from '../../application/doctor/doctor-service.js';
import { stripJsoncCommentsAndTrailingCommas } from '../../config/jsonc.js';
import { ModelProbeService } from './model-probe-service.js';

const FAKE_CLAUDE = path.join(HARNESS_DIR, 'fake-claude');
const FAKE_CODEX = path.join(HARNESS_DIR, 'fake-codex');
const FAKE_OPENCODE = path.join(HARNESS_DIR, 'fake-opencode');
const FAKE_PI = path.join(HARNESS_DIR, 'fake-pi');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutableScript(filePath: string, versionText: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `#!/usr/bin/env node\nif (process.argv.includes('--version')) { process.stdout.write(${JSON.stringify(`${versionText}\n`)}); process.exit(0); }\nprocess.exit(0);\n`,
    { encoding: 'utf8', mode: 0o755 },
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(
      `${filePath}.cmd`,
      `@ECHO off\r\n"${process.execPath}" "${filePath}" %*\r\n`,
      'utf8',
    );
  }
}

describe('M2 ModelProbeService', () => {
  it('stripJsoncCommentsAndTrailingCommas preserves URLs and comment-like strings while stripping comments & trailing commas', () => {
    const raw = `{
      // line comment with https://ignored.invalid
      "model": "openai/gpt-5",
      /* block comment
         with comma ,} and [ ] */
      "provider": {
        "custom": {
          "baseURL": "https://api.example.com/v1/*keep*/?a=1//keep",
          "models": {
            "m1": { "name": "a,}", }, // trailing comma before }
          },
        }, /* trailing comment */
      },
      "tags": [
        "one",
        "two", /* trailing comma in array */
      ],
    }`;
    const stripped = stripJsoncCommentsAndTrailingCommas(raw);
    const parsed = JSON.parse(stripped) as Record<string, unknown>;
    assert.equal(parsed['model'], 'openai/gpt-5');
    const provider = parsed['provider'] as Record<string, Record<string, unknown>>;
    assert.equal(provider['custom']!['baseURL'], 'https://api.example.com/v1/*keep*/?a=1//keep');
    const models = provider['custom']!['models'] as Record<string, Record<string, unknown>>;
    assert.equal(models['m1']!['name'], 'a,}');
    assert.deepEqual(parsed['tags'], ['one', 'two']);

    // A backslash-escaped backslash right before the closing quote must not be read as an escaped
    // quote: Windows paths and values ending in `\\` would otherwise leave the scanner "in string"
    // for the rest of the document and swallow the trailing comma.
    const escaped = String.raw`{
      "apiKey": "k\\",
      "path": "C:\\\\dir\\", // trailing comment after an escaped backslash
      "provider": { "p": { "options": { "apiKey": "v,}", }, }, },
    }`;
    const escapedStripped = stripJsoncCommentsAndTrailingCommas(escaped);
    let escapedParsed: Record<string, unknown> | null;
    try {
      escapedParsed = JSON.parse(escapedStripped) as Record<string, unknown>;
    } catch {
      escapedParsed = null;
    }
    assert.notEqual(
      escapedParsed,
      null,
      'an escaped backslash before the closing quote must not swallow the rest of the document',
    );
    const escapedRecord = escapedParsed as Record<string, unknown>;
    assert.equal(escapedRecord['apiKey'], 'k\\');
    assert.equal(escapedRecord['path'], 'C:\\\\dir\\');
    const escapedProvider = escapedRecord['provider'] as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    assert.equal(escapedProvider['p']!['options']!['apiKey'], 'v,}');
  });

  it(
    'probes all 4 executable engines (configs, variants, local Ollama/LM Studio, efforts, quota) and 2 readonly integrations without host env leakage',
    { timeout: 60_000 },
    async () => {
      const tmp = makeTempDir('ad-m2-model-probe-');
      const store = new SqliteStore({ dbPath: ':memory:' });
      const stateRoot = initializeStateRoot(path.join(tmp, 'state'));
      const supervisor = new ProcessSupervisor({
        statePaths: stateRoot.paths,
        processRunsRepo: store.repos.processRuns,
        backend: process.platform === 'win32' ? undefined : 'process_group',
      });
      try {
        const homeDir = path.join(tmp, 'home');
        const workspaceDir = path.join(tmp, 'workspace');
        const claudeCfgDir = path.join(tmp, 'claude-cfg');
        const codexHomeDir = path.join(tmp, 'codex-home');
        const xdgConfigHome = path.join(tmp, 'xdg-cfg');
        const xdgDataHome = path.join(tmp, 'xdg-data');
        const piAgentDir = path.join(tmp, 'pi-agent');
        const appDataDir = path.join(tmp, 'appdata');
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(workspaceDir, { recursive: true });
        fs.mkdirSync(claudeCfgDir, { recursive: true });
        fs.mkdirSync(codexHomeDir, { recursive: true });
        fs.mkdirSync(path.join(xdgConfigHome, 'opencode'), { recursive: true });
        fs.mkdirSync(path.join(xdgDataHome, 'opencode'), { recursive: true });
        fs.mkdirSync(piAgentDir, { recursive: true });
        fs.mkdirSync(appDataDir, { recursive: true });

        // Claude settings (user + workspace + workspace local)
        fs.writeFileSync(
          path.join(claudeCfgDir, 'settings.json'),
          JSON.stringify({ model: 'claude-opus-4-1' }),
        );
        fs.mkdirSync(path.join(workspaceDir, '.claude'), { recursive: true });
        fs.writeFileSync(
          path.join(workspaceDir, '.claude', 'settings.local.json'),
          JSON.stringify({ model: 'claude-sonnet-4-5-custom' }),
        );

        // Codex config.toml + *.config.toml + auth.json + unreferenced stale magpie-models.json
        fs.writeFileSync(path.join(codexHomeDir, 'auth.json'), '{"token":"fake"}');
        fs.writeFileSync(
          path.join(codexHomeDir, 'magpie-models.json'),
          JSON.stringify({ models: [{ slug: 'auto/qwen4-max' }, { slug: 'group/dynamic' }] }),
        );
        fs.writeFileSync(
          path.join(codexHomeDir, 'config.toml'),
          [
            '# Primary Codex config',
            'model = "gpt-5.3-codex"',
            'model_reasoning_effort = "high"',
            '',
            '[profiles.fast]',
            'model = "o4-mini"',
          ].join('\n'),
        );
        fs.writeFileSync(
          path.join(codexHomeDir, 'team.config.toml'),
          '[profiles.deep]\nmodel = "gpt-5-pro-team"\n',
        );

        // OpenCode opencode.jsonc (both `provider` and `providers`) + auth.json
        fs.writeFileSync(path.join(xdgDataHome, 'opencode', 'auth.json'), '{}');
        fs.writeFileSync(
          path.join(xdgConfigHome, 'opencode', 'opencode.jsonc'),
          `{
          // JSONC config
          "model": "anthropic/claude-sonnet-4-5#thinking",
          "provider": {
            "openrouter": {
              "models": {
                "qwen-3-coder": { "variants": { "fast": {}, "reasoning": {}, }, },
              },
            },
          },
          "providers": {
            "custom": {
              "models": ["my-local-model#max",],
            },
          },
        }`,
        );

        // Pi models.json + settings.json + auth.json
        fs.writeFileSync(path.join(piAgentDir, 'auth.json'), '{}');
        fs.writeFileSync(
          path.join(piAgentDir, 'models.json'),
          JSON.stringify({ providers: { custompi: { models: [{ id: 'pi-custom-1' }] } } }),
        );
        fs.writeFileSync(
          path.join(piAgentDir, 'settings.json'),
          JSON.stringify({ defaultModel: 'custompi/pi-custom-1', defaultThinkingLevel: 'xhigh' }),
        );

        // Cursor + Antigravity readonly files + fake binaries
        fs.mkdirSync(path.join(homeDir, '.cursor'), { recursive: true });
        fs.writeFileSync(path.join(homeDir, '.cursor', 'mcp.json'), '{}');
        const cursorDbPath = path.join(
          xdgConfigHome,
          'Cursor',
          'User',
          'globalStorage',
          'state.vscdb',
        );
        fs.mkdirSync(path.dirname(cursorDbPath), { recursive: true });
        fs.writeFileSync(cursorDbPath, 'sqlite');

        fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
        fs.writeFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), '{}');
        fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity'), { recursive: true });

        const fakeCursorBin = path.join(tmp, 'bin', 'cursor');
        const fakeAgyBin = path.join(tmp, 'bin', 'agy');
        writeExecutableScript(fakeCursorBin, '0.48.9 (fake-cursor)');
        writeExecutableScript(fakeAgyBin, '1.0.2 (fake-agy)');

        const env: NodeJS.ProcessEnv = {
          ...(process.env as NodeJS.ProcessEnv),
          HOME: homeDir,
          APPDATA: appDataDir,
          XDG_CONFIG_HOME: xdgConfigHome,
          XDG_DATA_HOME: xdgDataHome,
          CLAUDE_CONFIG_DIR: claudeCfgDir,
          CODEX_HOME: codexHomeDir,
          PI_CODING_AGENT_DIR: piAgentDir,
          AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE,
          AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX,
          AGENT_DELEGATE_OPENCODE_BIN: FAKE_OPENCODE,
          AGENT_DELEGATE_PI_BIN: FAKE_PI,
          AGENT_DELEGATE_CURSOR_BIN:
            process.platform === 'win32' ? `${fakeCursorBin}.cmd` : fakeCursorBin,
          AGENT_DELEGATE_AGY_BIN: process.platform === 'win32' ? `${fakeAgyBin}.cmd` : fakeAgyBin,
        };
        delete env['OPENCODE_CONFIG'];
        delete env['OPENCODE_CONFIG_DIR'];
        delete env['ANTHROPIC_MODEL'];
        delete env['CODEX_MODEL'];

        const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
        const mounter = new SessionOverlay({
          statePaths: stateRoot.paths,
          daemonToken: stateRoot.daemonToken,
        });
        const registry = new DriverRegistry();
        registry.register(
          new ClaudeCodeDriver({ supervisor, mounter, broker, env, userHomeDir: homeDir }),
        );
        registry.register(
          new CodexDriver({ supervisor, mounter, broker, env, userHomeDir: homeDir }),
        );
        registry.register(
          new OpenCodeDriver({ supervisor, mounter, broker, env, userHomeDir: homeDir }),
        );
        registry.register(new PiDriver({ supervisor, mounter, broker, env, userHomeDir: homeDir }));

        const quotaClient = new CodexQuotaClient({ env, userHomeDir: homeDir, supervisor });
        const doctorService = new DoctorService({
          probeRunner: defaultCommandProbeRunner,
          registry,
          quotaClient,
          stateDir: stateRoot.paths.stateDir,
          supervisorBackend: 'process_group',
          sqliteWal: true,
          env,
          userHomeDir: homeDir,
        });

        const fetchStub: typeof fetch = async (input) => {
          const url = String(input);
          if (url === 'http://127.0.0.1:11434/api/tags') {
            return new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:14b' }] }), {
              status: 200,
            });
          }
          if (url === 'http://127.0.0.1:1234/v1/models') {
            return new Response(JSON.stringify({ data: [{ id: 'deepseek-r1-local' }] }), {
              status: 200,
            });
          }
          throw new Error(`Unexpected fetch URL: ${url}`);
        };

        const probeService = new ModelProbeService({
          registry,
          doctorService,
          quotaClient,
          env,
          userHomeDir: homeDir,
          fetchImpl: fetchStub,
          platform: 'linux',
        });

        const response = DriversModelsResponseSchema.parse(
          await probeService.getModels({ refresh: true, workspacePath: workspaceDir }),
        );
        assert.equal(response.cached, false);
        assert.equal(response.engines.length, 5);

        const byId = new Map(response.engines.map((e) => [e.adapterId, e]));

        // Claude Code
        const claude = byId.get('claude-code')!;
        assert.equal(claude.executable, true);
        assert.equal(claude.installed, true);
        assert.deepEqual(claude.supportedEfforts, ['low', 'medium', 'high']);
        assert.equal(claude.supportedEfforts.includes('xhigh' as never), false);
        assert.equal(claude.defaultModel, 'claude-sonnet-4-5-custom');
        assert.ok(claude.models.includes('claude-opus-4-1'));
        assert.ok(claude.models.includes('claude-sonnet-4-5'));
        assert.equal(claude.configSources.length, 2);

        // Codex
        const codex = byId.get('codex')!;
        assert.equal(codex.installed, true);
        assert.deepEqual(codex.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
        assert.equal(codex.defaultEffort, 'high');
        assert.equal(codex.defaultModel, 'gpt-5.3-codex');
        assert.ok(codex.models.includes('o4-mini'));
        assert.ok(codex.models.includes('gpt-5-pro-team'));
        assert.equal(
          codex.models.includes('auto/qwen4-max'),
          false,
          'Native Codex config without model_catalog_json/custom provider must not load stale magpie-models.json',
        );
        assert.ok(codex.quota !== null && codex.quota.adapterId === 'codex');

        // OpenCode
        const opencode = byId.get('opencode')!;
        assert.equal(opencode.installed, true);
        assert.deepEqual(opencode.supportedEfforts, ['low', 'medium', 'high']);
        assert.equal(opencode.defaultModel, 'anthropic/claude-sonnet-4-5');
        assert.ok(opencode.models.includes('openrouter/qwen-3-coder'));
        assert.ok(opencode.models.includes('custom/my-local-model'));
        assert.ok(opencode.models.includes('ollama/qwen2.5-coder:14b'));
        assert.ok(opencode.models.includes('lmstudio/deepseek-r1-local'));
        assert.ok(opencode.modelVariants['anthropic/claude-sonnet-4-5']?.includes('thinking'));
        assert.ok(opencode.modelVariants['anthropic/claude-sonnet-4-5']?.includes('high'));
        assert.ok(opencode.modelVariants['openrouter/qwen-3-coder']?.includes('fast'));
        assert.ok(opencode.modelVariants['custom/my-local-model']?.includes('max'));

        // Pi
        const pi = byId.get('pi')!;
        assert.equal(pi.installed, true);
        assert.deepEqual(pi.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
        assert.equal(pi.defaultEffort, 'xhigh');
        assert.equal(pi.defaultModel, 'custompi/pi-custom-1');
        assert.ok(pi.models.includes('custompi/pi-custom-1'));
        assert.ok(pi.models.includes('anthropic/claude-sonnet-4-5'));

        // Readonly integrations
        assert.equal(response.readonlyIntegrations.length, 2);
        const cursor = response.readonlyIntegrations.find((r) => r.source === 'cursor')!;
        assert.equal(cursor.executable, false);
        assert.equal(cursor.detected, true);
        assert.equal(cursor.configExists, true);
        assert.equal(cursor.dbExists, true);
        assert.equal(cursor.dbPath, cursorDbPath);
        assert.equal(cursor.binaryAvailable, true);
        assert.equal(cursor.version, '0.48.9 (fake-cursor)');

        const agy = response.readonlyIntegrations.find((r) => r.source === 'antigravity')!;
        assert.equal(agy.executable, false);
        assert.equal(agy.detected, true);
        assert.equal(agy.configExists, true);
        assert.equal(agy.dbExists, true);
        assert.equal(agy.binaryAvailable, true);
        assert.equal(agy.version, '1.0.2 (fake-agy)');
      } finally {
        await supervisor.shutdownAll();
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('single-flight coalescing, TTL caching, refresh bypass, win32 APPDATA pathing, and ECONNREFUSED resilience', async () => {
    const tmp = makeTempDir('ad-m2-probe-cache-');
    let service: ModelProbeService | undefined;
    let shortTtlService: ModelProbeService | undefined;
    let releaseRevalidate: (() => void) | undefined;
    try {
      const homeDir = path.join(tmp, 'home');
      const appDataDir = path.join(tmp, 'custom-appdata');
      const cursorWinDb = path.join(appDataDir, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
      fs.mkdirSync(path.dirname(cursorWinDb), { recursive: true });
      fs.writeFileSync(cursorWinDb, 'win-db');

      const probeCalls: Record<AdapterId, number> = {
        'claude-code': 0,
        codex: 0,
        opencode: 0,
        pi: 0,
        antigravity: 0,
      };
      let probeGate: Promise<void> | null = null;
      const waitUntil = async (
        cond: () => boolean,
        timeoutMs = 2_000,
        label = 'condition',
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (!cond()) {
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for ${label}`);
          }
          await new Promise((r) => setTimeout(r, 5));
        }
      };
      const registry = new DriverRegistry();
      for (const adapterId of ['claude-code', 'codex', 'opencode', 'pi', 'antigravity'] as const) {
        registry.register({
          adapterId,
          capabilities: {
            interactiveApproval: false,
            mcpStreamableHttp: false,
            mcpStdio: false,
            persistentProcess: false,
          },
          async probe() {
            probeCalls[adapterId] += 1;
            if (probeGate !== null) {
              await probeGate;
            } else {
              await new Promise((r) => setTimeout(r, 25));
            }
            return {
              adapterId,
              installed: false,
              executablePath: null,
              version: null,
              authStatus: 'unknown',
              availableModels: [],
              capabilities: {
                interactiveApproval: false,
                mcpStreamableHttp: false,
                mcpStdio: false,
                persistentProcess: false,
              },
            };
          },
          startTurn() {
            throw new Error('unused');
          },
          async resolvePermission() {
            throw new Error('unused');
          },
          async disposeSession() {},
        });
      }

      const failingFetch: typeof fetch = async () => {
        const err = new Error('connect ECONNREFUSED 127.0.0.1');
        (err as NodeJS.ErrnoException).code = 'ECONNREFUSED';
        throw err;
      };

      const env: NodeJS.ProcessEnv = {
        HOME: homeDir,
        APPDATA: appDataDir,
        PATH: '',
        AGENT_DELEGATE_CURSOR_BIN: path.join(tmp, 'missing-cursor'),
        AGENT_DELEGATE_AGY_BIN: path.join(tmp, 'missing-agy'),
      };

      service = new ModelProbeService({
        registry,
        env,
        userHomeDir: homeDir,
        fetchImpl: failingFetch,
        localProbeTimeoutMs: 200,
        cacheTtlMs: 60_000,
        platform: 'win32',
      });

      // Concurrent callers coalesce to 1 probe per adapter.
      const [r1, r2] = await Promise.all([service.getModels(), service.getModels()]);
      assert.equal(r1.cached, false);
      assert.equal(r2.cached, false);
      assert.deepEqual(probeCalls, {
        'claude-code': 1,
        codex: 1,
        opencode: 1,
        pi: 1,
        antigravity: 1,
      });

      // Subsequent call within TTL returns cached: true with zero extra probes.
      const r3 = await service.getModels();
      assert.equal(r3.cached, true);
      assert.deepEqual(probeCalls, {
        'claude-code': 1,
        codex: 1,
        opencode: 1,
        pi: 1,
        antigravity: 1,
      });

      // Windows APPDATA cursor state.vscdb detected without cursor binary; antigravity absent cleanly.
      const cursor = r3.readonlyIntegrations.find((r) => r.source === 'cursor')!;
      assert.equal(cursor.detected, true);
      assert.equal(cursor.dbPath, cursorWinDb);
      assert.equal(cursor.dbExists, true);
      assert.equal(cursor.binaryAvailable, false);
      assert.equal(cursor.error, null);

      const agy = r3.readonlyIntegrations.find((r) => r.source === 'antigravity')!;
      assert.equal(agy.detected, false);
      assert.equal(agy.binaryAvailable, false);
      assert.equal(agy.error, null);

      // refresh: true bypasses cache.
      const r4 = await service.getModels({ refresh: true });
      assert.equal(r4.cached, false);
      assert.deepEqual(probeCalls, {
        'claude-code': 2,
        codex: 2,
        opencode: 2,
        pi: 2,
        antigravity: 2,
      });

      // Multi-key cache: querying with a workspacePath must NOT evict the default ('') key!
      const wsPathA = path.join(tmp, 'ws-a');
      fs.mkdirSync(wsPathA, { recursive: true });
      const rWsPrefer = await service.getModels({ workspacePath: wsPathA, preferCached: true });
      assert.equal(
        rWsPrefer.cached,
        true,
        'preferCached should immediately return warm default cache without blocking',
      );

      // Wait for background workspace refresh to launch, then coalesce/confirm both keys stay cached with zero thrashing.
      await waitUntil(
        () => Object.values(probeCalls).every((c) => c >= 3),
        2_000,
        'background workspace probe trigger from preferCached',
      );
      await service.getModels({ workspacePath: wsPathA });
      assert.deepEqual(
        probeCalls,
        { 'claude-code': 3, codex: 3, opencode: 3, pi: 3, antigravity: 3 },
        'Background workspace refresh must single-flight coalesce with direct caller',
      );
      const callsAfterBg = { ...probeCalls };
      const rDefaultAgain = await service.getModels();
      const rWsAgain = await service.getModels({ workspacePath: wsPathA });
      assert.equal(rDefaultAgain.cached, true);
      assert.equal(rWsAgain.cached, true);
      assert.deepEqual(
        probeCalls,
        callsAfterBg,
        'Alternating default and workspace keys must not thrash cache',
      );

      // Stale-while-revalidate: preferCached must return stale entry even while background revalidation is blocked on a locked gate.
      let tick = 0;
      shortTtlService = new ModelProbeService({
        registry,
        env,
        userHomeDir: homeDir,
        fetchImpl: failingFetch,
        localProbeTimeoutMs: 200,
        cacheTtlMs: 30,
        platform: 'win32',
        now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick)).toISOString(),
      });
      const warm = await shortTtlService.getModels({ workspacePath: wsPathA });
      assert.equal(warm.probedAt, '2026-01-01T00:00:01.000Z');
      const callsAfterWarm = probeCalls.codex;
      await new Promise((r) => setTimeout(r, 50));

      let revalidateReleased = false;
      probeGate = new Promise<void>((resolve) => {
        releaseRevalidate = () => {
          revalidateReleased = true;
          resolve();
        };
      });
      const staleFast = await shortTtlService.getModels({
        workspacePath: wsPathA,
        preferCached: true,
      });
      assert.equal(staleFast.cached, true);
      assert.equal(staleFast.probedAt, '2026-01-01T00:00:01.000Z');
      assert.equal(
        revalidateReleased,
        false,
        'preferCached must return stale entry immediately without waiting for background revalidation',
      );
      await waitUntil(
        () => probeCalls.codex === callsAfterWarm + 1,
        2_000,
        'stale-while-revalidate background trigger',
      );
      releaseRevalidate!();
      releaseRevalidate = undefined;
      probeGate = null;
      await waitUntil(
        () => shortTtlService!.getCachedModels(wsPathA)?.probedAt === '2026-01-01T00:00:02.000Z',
        2_000,
        'stale-while-revalidate cache update',
      );
      assert.equal(
        probeCalls.codex,
        callsAfterWarm + 1,
        'Stale-while-revalidate must trigger exactly one background refresh',
      );
    } finally {
      releaseRevalidate?.();
      await shortTtlService?.dispose();
      await service?.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('dispose() (and linked DoctorService.dispose()) aborts and reaps in-flight model/CLI probe children promptly', async () => {
    const tmp = makeTempDir('ad-m2-probe-dispose-');
    const pidLog = path.join(tmp, 'probe-pids.log');
    const readPids = (): number[] =>
      fs.existsSync(pidLog)
        ? fs
            .readFileSync(pidLog, 'utf8')
            .split(/\r?\n/)
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n > 1)
        : [];
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      const hungBin = path.join(tmp, 'hung-cursor');
      fs.writeFileSync(
        hungBin,
        `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + '\\n');\nsetInterval(() => {}, 1000);\n`,
        { mode: 0o755 },
      );
      fs.chmodSync(hungBin, 0o755);

      const registry = new DriverRegistry();
      const env: NodeJS.ProcessEnv = {
        HOME: tmp,
        APPDATA: tmp,
        PATH: process.env['PATH'] ?? '',
        AGENT_DELEGATE_CURSOR_BIN: hungBin,
        AGENT_DELEGATE_AGY_BIN: path.join(tmp, 'missing-agy'),
      };
      const doctorService = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ env }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env,
        userHomeDir: tmp,
      });
      const probeService = new ModelProbeService({
        registry,
        doctorService,
        env,
        userHomeDir: tmp,
        fetchImpl: async () => {
          throw new Error('offline');
        },
        probeTimeoutMs: 15_000,
        localProbeTimeoutMs: 200,
      });

      const modelsPromise = probeService.getModels({ refresh: true });
      const deadline = Date.now() + 3000;
      while (readPids().length < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const pids = readPids();
      assert.equal(pids.length, 1);
      assert.equal(isAlive(pids[0]!), true);

      // Disposing linked DoctorService cascades synchronously to ModelProbeService;
      // awaiting probeService.dispose() waits until the hung child is fully reaped.
      await doctorService.dispose();
      await probeService.dispose();
      await modelsPromise;
      assert.equal(
        isAlive(pids[0]!),
        false,
        `Hung model probe child ${pids[0]} must be reaped on dispose`,
      );
    } finally {
      for (const pid of readPids()) {
        if (isAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already dead.
          }
        }
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
