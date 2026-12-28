import { memoryFilesAdapter } from '../local-fs/memory-files.js';
import { nodeLocalFs } from '../local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { clampEffortToSupported } from '@agent-delegate/contracts';
import { EventBus } from '../bus/event-bus.js';
import {
  ensureStateDirectories,
  initializeStateRoot,
  resolveStatePaths,
} from '../../config/index.js';
import { SqliteStore } from '../sqlite/index.js';
import { ModelProbeService } from '../host-probe/model-probe-service.js';
import { buildClaudeTurnPlan } from '../drivers/claude-code/claude-config-injector.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { buildPiRpcArgs, buildPiTurnPlan } from '../drivers/pi/pi-config-injector.js';
import { SessionOverlay } from './session-overlay.js';
import { RosterService } from '../../application/workspaces/roster-service.js';
import { buildCodexConfigToml } from './codex-config-builder.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('M1 Magpie SessionOverlay Compatibility, Multi-Slash Probe & Extended ReasoningEffort', () => {
  it('inherits Codex Magpie model_provider, model_catalog_json, and [model_providers.magpie] without leaking daemonToken', async () => {
    const tmp = makeTempDir('ad-m1-codex-magpie-');
    try {
      const homeDir = path.join(tmp, 'home');
      const codexDir = path.join(homeDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });

      const catalogSourcePath = path.join(codexDir, 'magpie-models.json');
      fs.writeFileSync(
        catalogSourcePath,
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.3-astra',
              display_name: 'GPT-6.3 Astra',
              supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'ultra'],
            },
          ],
        }),
        'utf8',
      );
      fs.writeFileSync(path.join(codexDir, 'auth.json'), '{"token":"codex-auth"}\n', 'utf8');

      const { paths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
      fs.writeFileSync(
        path.join(codexDir, 'config.toml'),
        [
          'model = "gpt-6.3-astra"',
          'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
          'model_provider = "magpie"',
          `model_catalog_json = ${JSON.stringify(catalogSourcePath)}`,
          'approval_policy = "never"',
          '',
          '[model_providers.magpie]',
          'name = "Magpie"',
          'base_url = "http://127.0.0.1:28765/v1"',
          'wire_api = "responses"',
          `leaked_line = "${daemonToken}"`,
          '',
          '[mcp_servers.user_local]',
          'url = "http://127.0.0.1:9999/mcp"',
        ].join('\n'),
        'utf8',
      );

      const mounter = new SessionOverlay({
        statePaths: paths,
        daemonToken,
        userHomeDir: homeDir,
      });

      const mounted = await mounter.mountOverlay({
        sessionId: 'sess_magpie_codex',
        adapterId: 'codex',
        model: 'gpt-6.3-astra',
        readOnly: true,
        mcpUrl: 'http://127.0.0.1:43111/mcp',
      });

      const generatedToml = fs.readFileSync(mounted.codexConfigPath, 'utf8');
      assert.match(generatedToml, /sandbox_mode = "read-only"/);
      assert.match(
        generatedToml,
        /openai_base_url = "http:\/\/127\.0\.0\.1:3425\/backend-api\/codex"/,
      );
      assert.match(generatedToml, /model_provider = "magpie"/);
      assert.match(generatedToml, /\[model_providers\.magpie\]/);
      assert.match(generatedToml, /base_url = "http:\/\/127\.0\.0\.1:28765\/v1"/);
      assert.equal(generatedToml.includes('user_local'), false);
      assert.equal(generatedToml.includes(daemonToken), false);

      const expectedOverlayCatalog = path.join(mounted.codexHomeDir, 'magpie-models.json');
      assert.equal(fs.existsSync(expectedOverlayCatalog), true);
      assert.equal(
        generatedToml.includes(`model_catalog_json = ${JSON.stringify(expectedOverlayCatalog)}`),
        true,
      );

      // Pure function verification as well
      const pureToml = buildCodexConfigToml({
        mcpServerName: 'agent-delegate',
        sessionMcpToken: 'b'.repeat(64),
        mcpRefs: [],
        systemPromptPath: '/tmp/sys.md',
        systemPromptContent: 'You are a reviewer.',
        readOnly: true,
        userCodexConfigRaw:
          'model_provider = "magpie"\n[model_providers.magpie]\nbase_url = "http://127.0.0.1:28765/v1"\n',
      });
      assert.match(pureToml, /model_provider = "magpie"/);
      assert.match(pureToml, /\[model_providers\.magpie\]/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('symlinks Pi settings.json and OpenCode auth.json, and preserves magpie/ prefix on multi-slash models', async () => {
    const tmp = makeTempDir('ad-m1-pi-opencode-');
    try {
      const homeDir = path.join(tmp, 'home');
      const piDir = path.join(homeDir, '.pi', 'agent');
      const ocDataDir = path.join(homeDir, '.local', 'share', 'opencode');
      const ocCfgDir = path.join(homeDir, '.config', 'opencode');
      fs.mkdirSync(piDir, { recursive: true });
      fs.mkdirSync(ocDataDir, { recursive: true });
      fs.mkdirSync(ocCfgDir, { recursive: true });

      fs.writeFileSync(
        path.join(piDir, 'models.json'),
        JSON.stringify({
          providers: {
            magpie: {
              baseUrl: 'http://127.0.0.1:28765/v1',
              models: [
                { id: 'blue/volcengine/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
                { id: 'group/dynamic', name: '动态承接' },
              ],
            },
          },
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(piDir, 'settings.json'),
        JSON.stringify({
          defaultProvider: 'magpie',
          defaultModel: 'blue/volcengine/deepseek-v4.1-flash',
          defaultThinkingLevel: 'max',
        }),
        'utf8',
      );
      fs.writeFileSync(path.join(ocDataDir, 'auth.json'), '{"magpie":{"key":"local"}}\n', 'utf8');
      fs.writeFileSync(
        path.join(ocCfgDir, 'opencode.json'),
        JSON.stringify({
          provider: {
            magpie: {
              options: { baseURL: 'http://127.0.0.1:28765/v1' },
              models: {
                'antigravity/gemini-2.5-pro': { name: 'Antigravity Gemini Pro' },
              },
            },
          },
        }),
        'utf8',
      );

      const { paths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
      const mounter = new SessionOverlay({
        statePaths: paths,
        daemonToken,
        userHomeDir: homeDir,
      });

      const piMounted = await mounter.mountOverlay({
        sessionId: 'sess_pi_magpie',
        adapterId: 'pi',
      });
      assert.equal(fs.existsSync(path.join(piMounted.piAgentDir, 'settings.json')), true);
      assert.equal(fs.existsSync(path.join(piMounted.piAgentDir, 'models.json')), true);

      const ocMounted = await mounter.mountOverlay({
        sessionId: 'sess_oc_magpie',
        adapterId: 'opencode',
      });
      assert.equal(
        fs.existsSync(path.join(ocMounted.overlayDir, 'opencode-data', 'opencode', 'auth.json')),
        true,
      );

      const registry = new DriverRegistry();
      const probe = new ModelProbeService({
        registry,
        userHomeDir: homeDir,
        env: {
          HOME: homeDir,
          PI_CODING_AGENT_DIR: piDir,
          XDG_CONFIG_HOME: path.join(homeDir, '.config'),
          XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
          PATH: '',
        },
        fetchImpl: async () => {
          throw new Error('offline');
        },
      });
      const res = await probe.getModels({ refresh: true });
      const piEngine = res.engines.find((e) => e.adapterId === 'pi')!;
      assert.ok(piEngine.models.includes('magpie/blue/volcengine/deepseek-v4.1-flash'));
      assert.ok(piEngine.models.includes('magpie/group/dynamic'));
      assert.equal(piEngine.defaultModel, 'magpie/blue/volcengine/deepseek-v4.1-flash');
      assert.equal(piEngine.defaultEffort, 'max');
      assert.ok(
        piEngine.supportedEfforts.includes('max'),
        'Pi supportedEfforts must include max when configured',
      );

      // Pi CLI natively accepts --thinking max (and clamps ultra -> max); Claude keeps xhigh->high and supports max
      const piMaxPlan = buildPiTurnPlan(
        {
          runId: 'run_pi_max',
          sessionId: 'sess_pi_max',
          workspaceId: 'ws_1',
          prompt: 'hi',
          cwd: tmp,
          sandboxDir: piMounted.overlayDir,
          env: { PI_CODING_AGENT_DIR: piMounted.piAgentDir },
          reasoningEffort: 'max',
        },
        { env: { PI_CODING_AGENT_DIR: piMounted.piAgentDir } },
      );
      assert.equal(piMaxPlan.args[piMaxPlan.args.indexOf('--thinking') + 1], 'max');
      const piUltraReq = {
        runId: 'run_pi_ultra',
        sessionId: 'sess_pi_ultra',
        workspaceId: 'ws_1',
        prompt: 'hi',
        cwd: tmp,
        sandboxDir: piMounted.overlayDir,
        env: { PI_CODING_AGENT_DIR: piMounted.piAgentDir },
        reasoningEffort: 'ultra' as const,
      };
      const piUltraPlan = buildPiTurnPlan(piUltraReq, {
        env: { PI_CODING_AGENT_DIR: piMounted.piAgentDir },
      });
      const piUltraRpcArgs = buildPiRpcArgs(
        piUltraReq,
        piUltraPlan,
        { noApprove: false, noContextFiles: false, builtinMcp: false },
        path.join(tmp, 'hook.mjs'),
      );
      assert.equal(piUltraRpcArgs[piUltraRpcArgs.indexOf('--thinking') + 1], 'max');

      const claudeMaxPlan = buildClaudeTurnPlan(
        {
          runId: 'run_cl_max',
          sessionId: 'sess_cl_max',
          workspaceId: 'ws_1',
          prompt: 'hi',
          cwd: tmp,
          env: {},
          reasoningEffort: 'max',
        },
        { env: {}, hasMcpServer: false },
      );
      assert.equal(claudeMaxPlan.args[claudeMaxPlan.args.indexOf('--effort') + 1], 'max');
      const claudeUltraPlan = buildClaudeTurnPlan(
        {
          runId: 'run_cl_ultra',
          sessionId: 'sess_cl_ultra',
          workspaceId: 'ws_1',
          prompt: 'hi',
          cwd: tmp,
          env: {},
          reasoningEffort: 'ultra',
        },
        { env: {}, hasMcpServer: false },
      );
      assert.equal(claudeUltraPlan.args[claudeUltraPlan.args.indexOf('--effort') + 1], 'max');

      const ocEngine = res.engines.find((e) => e.adapterId === 'opencode')!;
      assert.ok(ocEngine.models.includes('magpie/antigravity/gemini-2.5-pro'));

      assert.equal(res.magpieCatalog?.detected, true);
      assert.equal(res.magpieCatalog?.endpointUrl, 'http://127.0.0.1:28765/v1');
      assert.ok(res.magpieCatalog?.routingGroups.includes('group/dynamic'));
      assert.ok((res.magpieCatalog?.doubleRoutingHint ?? '').includes('group/dynamic'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('round-trips max/ultra ReasoningEffort, permissionMode, executionTarget, and atomic memoMarkdown', async () => {
    const tmp = makeTempDir('ad-m1-effort-roundtrip-');
    const statePaths = resolveStatePaths(path.join(tmp, 'state'));
    ensureStateDirectories(statePaths);
    const store = new SqliteStore({ dbPath: statePaths.dbPath });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      assert.equal(clampEffortToSupported('ultra', ['low', 'medium', 'high', 'xhigh']), 'xhigh');
      assert.equal(clampEffortToSupported('max', ['low', 'medium', 'high']), 'high');
      assert.equal(clampEffortToSupported('ultra', ['low', 'medium', 'high', 'ultra']), 'ultra');

      const roster = new RosterService({
        localFs: nodeLocalFs,
        memoryFiles: memoryFilesAdapter,
        statePaths,
        rosterRepo: store.repos.rosterAgents,
        skillsRepo: store.repos.skillsIndex,
        eventBus,
      });

      const reviewer = roster.createAgent({
        displayName: '方案与代码审核员',
        monogram: 'CR',
        canDelegate: false,
        permissionMode: 'readonly_review',
        adapterId: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'ultra',
        specialtySummary: '高难度方案设计、方案审核与代码审核',
        memoMarkdown: '# Review Rules\nAlways check race conditions.\n',
      });
      assert.equal(reviewer.reasoningEffort, 'ultra');
      assert.equal(reviewer.permissionMode, 'readonly_review');
      assert.match(
        roster.getAgentMemo(reviewer.id).contentMarkdown,
        /Always check race conditions/,
      );

      const updated = roster.updateAgent(reviewer.id, {
        reasoningEffort: 'max',
        executionTarget: 'antigravity_ide',
        memoMarkdown: '# Updated Memo\n',
      });
      assert.equal(updated.reasoningEffort, 'max');
      assert.equal(updated.executionTarget, 'antigravity_ide');
      assert.equal(roster.getAgent(reviewer.id).reasoningEffort, 'max');
      assert.match(roster.getAgentMemo(reviewer.id).contentMarkdown, /# Updated Memo/);

      const ws = store.repos.workspaces.create({
        id: 'ws_effort_1',
        name: 'Effort WS',
        kind: 'virtual',
        repoPath: null,
      });
      const ch = store.repos.channels.create({
        id: 'ch_effort_1',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Ultra Thread',
        plannerAgentId: null,
        sessionEffortOverride: 'ultra',
      });
      assert.equal(ch.sessionEffortOverride, 'ultra');
      assert.equal(store.repos.channels.findById(ch.id)?.sessionEffortOverride, 'ultra');
    } finally {
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('probeMagpieCatalog prefers Pi/OpenCode /v1 baseUrl over Codex /backend-api/codex and normalizes Codex-only /backend-api/codex -> /v1', async () => {
    const runProbe = async (
      setup: (dirs: {
        homeDir: string;
        codexDir: string;
        piDir: string;
        ocDir: string;
        extraEnv: Record<string, string>;
      }) => void,
    ) => {
      const tmp = makeTempDir('ad-magpie-url-probe-');
      try {
        const homeDir = path.join(tmp, 'home');
        const codexDir = path.join(homeDir, '.codex');
        const piDir = path.join(homeDir, '.pi', 'agent');
        const ocDir = path.join(homeDir, '.config', 'opencode');
        const extraEnv: Record<string, string> = {};
        fs.mkdirSync(codexDir, { recursive: true });
        fs.mkdirSync(piDir, { recursive: true });
        fs.mkdirSync(ocDir, { recursive: true });
        setup({ homeDir, codexDir, piDir, ocDir, extraEnv });

        const registry = new DriverRegistry();
        const probe = new ModelProbeService({
          registry,
          userHomeDir: homeDir,
          env: {
            HOME: homeDir,
            CODEX_HOME: codexDir,
            PI_CODING_AGENT_DIR: piDir,
            OPENCODE_CONFIG_DIR: ocDir,
            XDG_CONFIG_HOME: path.join(homeDir, '.config'),
            XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
            PATH: '',
            ...extraEnv,
          },
          fetchImpl: async () => {
            throw new Error('offline');
          },
        });
        return await probe.getModels({ refresh: true });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    };

    // 1. Codex (/backend-api/codex) + Pi (/v1) -> must prefer Pi's /v1 baseUrl
    const resCodexAndPi = await runProbe(({ codexDir, piDir }) => {
      fs.writeFileSync(
        path.join(codexDir, 'config.toml'),
        [
          'model_provider = "magpie"',
          'model = "gpt-5.3-codex"',
          '[model_providers.magpie]',
          'base_url = "http://127.0.0.1:28765/backend-api/codex"',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(piDir, 'models.json'),
        JSON.stringify({
          providers: {
            magpie: {
              baseUrl: 'http://127.0.0.1:29001/v1',
              models: [{ id: 'blue/volcengine/deepseek-v4.1-flash' }],
            },
          },
        }),
      );
    });
    assert.equal(resCodexAndPi.magpieCatalog?.detected, true);
    assert.equal(resCodexAndPi.magpieCatalog?.endpointUrl, 'http://127.0.0.1:29001/v1');

    // 2. Codex (/backend-api/codex) + OpenCode (/v1), no Pi -> must prefer OpenCode's /v1 baseURL
    const resCodexAndOc = await runProbe(({ codexDir, ocDir }) => {
      fs.writeFileSync(
        path.join(codexDir, 'config.toml'),
        [
          'model_provider = "magpie"',
          '[model_providers.magpie]',
          'base_url = "http://127.0.0.1:28765/backend-api/codex"',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(ocDir, 'opencode.json'),
        JSON.stringify({
          provider: {
            magpie: {
              options: { baseURL: 'http://127.0.0.1:29002/v1/' },
              models: { 'antigravity/gemini-2.5-pro': {} },
            },
          },
        }),
      );
    });
    assert.equal(resCodexAndOc.magpieCatalog?.detected, true);
    assert.equal(resCodexAndOc.magpieCatalog?.endpointUrl, 'http://127.0.0.1:29002/v1');

    // 3. Codex-only (/backend-api/codex/) -> must normalize to /v1
    const resCodexOnly = await runProbe(({ codexDir }) => {
      fs.writeFileSync(
        path.join(codexDir, 'config.toml'),
        [
          'model_provider = "magpie"',
          '[model_providers.magpie]',
          'base_url = "http://127.0.0.1:28765/backend-api/codex/"',
        ].join('\n'),
      );
    });
    assert.equal(resCodexOnly.magpieCatalog?.detected, true);
    assert.equal(resCodexOnly.magpieCatalog?.endpointUrl, 'http://127.0.0.1:28765/v1');

    // 4. Codex-only top-level openai_base_url + magpie-models.json (no [model_providers.magpie]) -> normalizes to /v1
    const resCodexTopLevel = await runProbe(({ codexDir }) => {
      fs.writeFileSync(
        path.join(codexDir, 'magpie-models.json'),
        JSON.stringify({ models: [{ slug: 'gpt-6.3-astra' }] }),
      );
      fs.writeFileSync(
        path.join(codexDir, 'config.toml'),
        [
          'model = "gpt-6.3-astra"',
          'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
          'model_catalog_json = "magpie-models.json"',
        ].join('\n'),
      );
    });
    assert.equal(resCodexTopLevel.magpieCatalog?.detected, true);
    assert.equal(resCodexTopLevel.magpieCatalog?.endpointUrl, 'http://127.0.0.1:3425/v1');

    // 5. Codex [model_providers.Magpie] (mixed-case) + OPENCODE_CONFIG explicit file -> prefers OpenCode /v1
    const resOcEnvCfg = await runProbe(({ homeDir, codexDir, extraEnv }) => {
      const customOcCfg = path.join(homeDir, 'custom-opencode.json');
      fs.writeFileSync(
        path.join(codexDir, 'config.toml'),
        [
          'model_provider = "Magpie"',
          '[model_providers.Magpie]',
          'base_url = "http://127.0.0.1:28765/backend-api/codex/v1"',
        ].join('\n'),
      );
      fs.writeFileSync(
        customOcCfg,
        JSON.stringify({
          provider: {
            magpie: {
              options: { baseURL: 'http://127.0.0.1:29003/v1' },
              models: { 'antigravity/gemini-2.5-pro': {} },
            },
          },
        }),
      );
      extraEnv['OPENCODE_CONFIG'] = customOcCfg;
    });
    assert.equal(resOcEnvCfg.magpieCatalog?.detected, true);
    assert.equal(resOcEnvCfg.magpieCatalog?.endpointUrl, 'http://127.0.0.1:29003/v1');

    // 6. Non-Magpie Codex openai_base_url (https://api.openai.com/v1) must NOT falsely detect Magpie
    const resNonMagpie = await runProbe(({ codexDir }) => {
      fs.writeFileSync(
        path.join(codexDir, 'config.toml'),
        ['model = "gpt-5.3-codex"', 'openai_base_url = "https://api.openai.com/v1"'].join('\n'),
      );
    });
    assert.equal(resNonMagpie.magpieCatalog, undefined);
  });
});
