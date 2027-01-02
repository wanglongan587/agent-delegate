import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MagpieCatalogProbeSchema } from '@agent-delegate/contracts';
import { probeMagpieCatalogIntegration } from './magpie-catalog-probe.js';
import { resolveModelProbePaths } from './model-probe-parsers.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('adapters/host-probe/magpie-catalog-probe', () => {
  it('probes live gateway /v1/models from gateway.json and merges non-secret providers.json metadata', async () => {
    const tmp = makeTempDir('ad-magpie-live-probe-');
    try {
      const homeDir = path.join(tmp, 'home');
      const magpieDir = path.join(homeDir, '.config', 'magpie');
      fs.mkdirSync(magpieDir, { recursive: true });
      fs.writeFileSync(
        path.join(magpieDir, 'gateway.json'),
        JSON.stringify({ addr: '127.0.0.1:43425', pid: 1234 }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(magpieDir, 'providers.json'),
        JSON.stringify({
          providers: [
            { id: 'blue', name: '本人blue', key: 'sk-secret-must-not-appear' },
            { id: 'jiahao', name: 'jiahao', key: 'sk-secret-2' },
            { id: 'codex', name: '' },
          ],
          groups: [
            {
              id: 'dynamic',
              name: '动态承接',
              routing: 'order',
              members: ['blue/MiniMax-M4', 'codex/gpt-6.3-astra'],
            },
          ],
        }),
        'utf8',
      );

      let seenAuth: string | null = null;
      let seenUrl = '';
      const fetchImpl: typeof fetch = async (input, init) => {
        seenUrl = String(input);
        const headers = new Headers(init?.headers);
        seenAuth = headers.get('authorization');
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'group/dynamic',
                display_name: '动态承接',
                magpie_label: '动态承接 · routing group',
                description: '全流程动态路由',
                owned_by: 'blue',
                reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                modalities: { input: ['text', 'image'] },
              },
              {
                id: 'auto/glm-5.4',
                display_name: 'GLM-5.4',
                magpie_label: 'GLM-5.4 · routing group',
                owned_by: 'jiahao',
                reasoning_levels: ['low', 'high', 'max'],
              },
              {
                id: 'blue/volcengine/deepseek-v4.1-flash',
                display_name: 'DeepSeek V4.1 Flash',
                magpie_label: 'DeepSeek V4.1 Flash · 本人blue',
                owned_by: 'blue',
                reasoning_levels: ['low', 'high', 'max'],
                modalities: { input: ['text', 'image'] },
              },
              {
                id: 'jiahao/qwen4-max',
                display_name: 'Qwen4 Max',
                magpie_label: 'Qwen4 Max · jiahao',
                owned_by: 'jiahao',
                reasoning_levels: ['low', 'high', 'xhigh'],
              },
              {
                id: 'codex/gpt-6.3-astra',
                display_name: 'GPT-6.3 Astra',
                magpie_label: 'GPT-6.3 Astra · ChatGPT',
                owned_by: 'codex',
                reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const paths = resolveModelProbePaths(
        {
          HOME: homeDir,
          XDG_CONFIG_HOME: path.join(homeDir, '.config'),
          APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
          PATH: '',
        },
        homeDir,
      );
      const result = MagpieCatalogProbeSchema.parse(
        await probeMagpieCatalogIntegration(null, paths, {
          fetchImpl,
          localProbeTimeoutMs: 500,
        }),
      );

      assert.equal(seenUrl, 'http://127.0.0.1:43425/v1/models');
      assert.equal(seenAuth, 'Bearer magpie');
      assert.equal(result.detected, true);
      assert.equal(result.gatewayReachable, true);
      assert.equal(result.endpointUrl, 'http://127.0.0.1:43425/v1');
      assert.deepEqual(result.routingGroups, ['group/dynamic', 'auto/glm-5.4']);
      assert.deepEqual(result.routingGroupDetails, [
        {
          id: 'group/dynamic',
          displayName: '动态承接',
          description: '全流程动态路由',
          routing: 'order',
          memberCount: 2,
        },
        {
          id: 'auto/glm-5.4',
          displayName: 'GLM-5.4',
        },
      ]);
      assert.deepEqual(result.providers, [
        { id: 'blue', displayName: '本人blue', modelCount: 1 },
        { id: 'jiahao', displayName: 'jiahao', modelCount: 1 },
        { id: 'codex', displayName: 'ChatGPT', modelCount: 1 },
      ]);
      assert.equal(JSON.stringify(result).includes('sk-secret-must-not-appear'), false);
      assert.equal(JSON.stringify(result).includes('sk-secret-2'), false);
      const volc = result.models.find((m) => m.id === 'blue/volcengine/deepseek-v4.1-flash');
      assert.equal(volc?.provider, 'blue');
      assert.equal(volc?.providerName, '本人blue');
      assert.equal(volc?.supportsVision, true);
      assert.equal(volc?.isRoutingGroup, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('falls back cleanly when live gateway is unreachable while preserving providers.json groups', async () => {
    const tmp = makeTempDir('ad-magpie-offline-probe-');
    try {
      const homeDir = path.join(tmp, 'home');
      const magpieDir = path.join(homeDir, '.config', 'magpie');
      fs.mkdirSync(magpieDir, { recursive: true });
      fs.writeFileSync(
        path.join(magpieDir, 'gateway.json'),
        JSON.stringify({ addr: '127.0.0.1:43426' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(magpieDir, 'providers.json'),
        JSON.stringify({
          groups: [{ id: 'dynamic', name: '动态承接', routing: 'order', members: ['a/b'] }],
        }),
        'utf8',
      );

      const paths = resolveModelProbePaths(
        {
          HOME: homeDir,
          XDG_CONFIG_HOME: path.join(homeDir, '.config'),
          APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
          PATH: '',
        },
        homeDir,
      );
      const result = await probeMagpieCatalogIntegration(null, paths, {
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED');
        },
        localProbeTimeoutMs: 200,
      });

      assert.equal(result.detected, true);
      assert.equal(result.gatewayReachable, false);
      assert.equal(result.endpointUrl, 'http://127.0.0.1:43426/v1');
      assert.deepEqual(result.routingGroups, ['group/dynamic']);
      assert.equal(result.routingGroupDetails[0]?.displayName, '动态承接');
      assert.equal(result.routingGroupDetails[0]?.memberCount, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not falsely detect host Magpie gateway in an isolated empty home directory', async () => {
    const tmp = makeTempDir('ad-magpie-empty-home-');
    try {
      let fetchCalled = false;
      const paths = resolveModelProbePaths(
        {
          HOME: tmp,
          XDG_CONFIG_HOME: path.join(tmp, '.config'),
          APPDATA: path.join(tmp, 'AppData', 'Roaming'),
          PATH: '',
        },
        tmp,
      );
      const result = await probeMagpieCatalogIntegration(null, paths, {
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response('{}', { status: 200 });
        },
      });
      assert.equal(fetchCalled, false);
      assert.equal(result.detected, false);
      assert.equal(result.gatewayReachable, false);
      assert.equal(result.endpointUrl, null);
      assert.deepEqual(result.models, []);
      assert.deepEqual(result.providers, []);
      assert.deepEqual(result.routingGroups, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prefers live gateway entries over stale offline group aliases and bare Codex slugs', async () => {
    const tmp = makeTempDir('ad-magpie-live-dedupe-');
    try {
      const homeDir = path.join(tmp, 'home');
      const magpieDir = path.join(homeDir, '.config', 'magpie');
      const codexDir = path.join(homeDir, '.codex');
      fs.mkdirSync(magpieDir, { recursive: true });
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(
        path.join(magpieDir, 'gateway.json'),
        JSON.stringify({ addr: '127.0.0.1:43427' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(magpieDir, 'providers.json'),
        JSON.stringify({
          groups: [
            { id: 'dynamic', name: '动态承接', routing: 'order', members: ['a/b'] },
            { id: 'auto-glm-5-4', name: 'GLM-5.4', routing: 'order', members: ['c/d'] },
          ],
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexDir, 'magpie-models.json'),
        JSON.stringify({
          models: [
            { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra' },
            { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol' },
          ],
        }),
        'utf8',
      );

      const paths = resolveModelProbePaths(
        {
          HOME: homeDir,
          XDG_CONFIG_HOME: path.join(homeDir, '.config'),
          APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
          PATH: '',
        },
        homeDir,
      );
      const result = await probeMagpieCatalogIntegration(null, paths, {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              data: [
                {
                  id: 'group/dynamic',
                  display_name: '动态承接',
                  magpie_label: '动态承接 · routing group',
                },
                {
                  id: 'auto/glm-5.4',
                  display_name: 'GLM-5.4',
                  magpie_label: 'GLM-5.4 · routing group',
                },
                {
                  id: 'codex/gpt-6.3-astra',
                  display_name: 'GPT-6.3 Astra',
                  magpie_label: 'GPT-6.3 Astra · ChatGPT',
                  owned_by: 'codex',
                },
                {
                  id: 'codex/gpt-6.2-sol',
                  display_name: 'GPT-6.2 Sol',
                  magpie_label: 'GPT-6.2 Sol · ChatGPT',
                  owned_by: 'codex',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        localProbeTimeoutMs: 500,
      });

      assert.equal(result.gatewayReachable, true);
      assert.deepEqual(result.routingGroups, ['group/dynamic', 'auto/glm-5.4']);
      assert.deepEqual(result.providers, [{ id: 'codex', displayName: 'ChatGPT', modelCount: 2 }]);
      assert.equal(result.models.length, 4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
