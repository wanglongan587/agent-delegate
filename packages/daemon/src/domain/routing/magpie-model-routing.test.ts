import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  friendlyMagpieProviderName,
  isMagpieRoutingGroupId,
  normalizeMagpieGatewayAddrToV1Url,
  parseMagpieLabelMeta,
  resolveMagpieOpenAiV1BaseUrl,
  stripMagpieModelPrefix,
} from './magpie-model-routing.js';

describe('domain/routing/magpie-model-routing', () => {
  it('strips only a single leading magpie/ prefix while preserving multi-slash IDs', () => {
    assert.equal(stripMagpieModelPrefix(undefined), null);
    assert.equal(stripMagpieModelPrefix('   '), null);
    assert.equal(stripMagpieModelPrefix('magpie/   '), null);
    assert.equal(
      stripMagpieModelPrefix('magpie/blue/volcengine/deepseek-v4.1-flash'),
      'blue/volcengine/deepseek-v4.1-flash',
    );
    assert.equal(stripMagpieModelPrefix('magpie/magpie/foo'), 'magpie/foo');
    assert.equal(stripMagpieModelPrefix('auto/glm-5.4'), 'auto/glm-5.4');
  });

  it('classifies group/*, auto/*, and routing group labels accurately', () => {
    assert.equal(isMagpieRoutingGroupId('group/dynamic'), true);
    assert.equal(isMagpieRoutingGroupId('auto/glm-5.4'), true);
    assert.equal(isMagpieRoutingGroupId('custom/team', 'Team · routing group'), true);
    assert.equal(isMagpieRoutingGroupId('custom/team', 'TEAM · ROUTING GROUP  '), true);
    assert.equal(isMagpieRoutingGroupId('blue/MiniMax-M4', 'MiniMax-M4 · 本人blue'), false);
    assert.equal(isMagpieRoutingGroupId('codex/gpt-6.3-astra', null), false);
  });

  it('parses magpie_label display names and provider names with fallbacks', () => {
    assert.deepEqual(
      parseMagpieLabelMeta({
        strippedId: 'group/dynamic',
        magpieLabel: '动态承接 · routing group',
        ownedBy: 'blue',
      }),
      {
        isRoutingGroup: true,
        provider: 'routing-group',
        providerName: '路由组',
        displayNameFromLabel: '动态承接',
      },
    );

    assert.deepEqual(
      parseMagpieLabelMeta({
        strippedId: 'auto/deepseek-v4.1-flash-1214',
        magpieLabel: 'DeepSeek V4.1 Flash 1214 · routing group',
        ownedBy: 'jiahao',
      }),
      {
        isRoutingGroup: true,
        provider: 'routing-group',
        providerName: '路由组',
        displayNameFromLabel: 'DeepSeek V4.1 Flash 1214',
      },
    );

    assert.deepEqual(
      parseMagpieLabelMeta({
        strippedId: 'blue/volcengine/deepseek-v4.1-flash',
        magpieLabel: 'DeepSeek V4.1 Flash · 本人blue',
        ownedBy: 'blue',
      }),
      {
        isRoutingGroup: false,
        provider: 'blue',
        providerName: '本人blue',
        displayNameFromLabel: 'DeepSeek V4.1 Flash',
      },
    );

    assert.deepEqual(
      parseMagpieLabelMeta({
        strippedId: 'alpha/model-1',
        magpieLabel: 'Part A · Part B · MyVendor',
      }),
      {
        isRoutingGroup: false,
        provider: 'alpha',
        providerName: 'MyVendor',
        displayNameFromLabel: 'Part A · Part B',
      },
    );

    assert.deepEqual(
      parseMagpieLabelMeta({
        strippedId: 'jiahao/qwen4-max',
        providerNameById: new Map([['jiahao', 'Jiahao Aliyun']]),
      }),
      {
        isRoutingGroup: false,
        provider: 'jiahao',
        providerName: 'Jiahao Aliyun',
        displayNameFromLabel: null,
      },
    );

    assert.equal(
      parseMagpieLabelMeta({ strippedId: 'codex/gpt-6.3-astra' }).providerName,
      'ChatGPT',
    );
    assert.equal(
      parseMagpieLabelMeta({ strippedId: 'antigravity/gemini-2.5' }).provider,
      'antigravity',
    );
    assert.equal(parseMagpieLabelMeta({ strippedId: 'gpt-5-mini' }).provider, 'chatgpt');
    assert.equal(parseMagpieLabelMeta({ strippedId: 'claude-sonnet-4-5' }).provider, 'claude');
    assert.equal(parseMagpieLabelMeta({ strippedId: 'gemini-2.5-pro' }).provider, 'gemini');
    assert.equal(
      parseMagpieLabelMeta({ strippedId: 'bare-model', ownedBy: 'custom' }).provider,
      'custom',
    );
    assert.equal(parseMagpieLabelMeta({ strippedId: 'bare-model' }).provider, 'magpie');
    assert.equal(friendlyMagpieProviderName('codex'), 'ChatGPT');
    assert.equal(friendlyMagpieProviderName('claude'), 'Claude');
    assert.equal(friendlyMagpieProviderName('gemini'), 'Gemini');
    assert.equal(friendlyMagpieProviderName('antigravity'), 'Antigravity');
    assert.equal(friendlyMagpieProviderName('routing-group'), '路由组');
    assert.equal(friendlyMagpieProviderName('jiahao2'), 'jiahao2');
  });

  it('normalizes gateway addresses and OpenAI base URLs', () => {
    assert.equal(resolveMagpieOpenAiV1BaseUrl(''), '');
    assert.equal(resolveMagpieOpenAiV1BaseUrl('http://127.0.0.1:3425'), 'http://127.0.0.1:3425/v1');
    assert.equal(
      resolveMagpieOpenAiV1BaseUrl('http://127.0.0.1:3425/'),
      'http://127.0.0.1:3425/v1',
    );
    assert.equal(
      resolveMagpieOpenAiV1BaseUrl('http://127.0.0.1:3425/v1/'),
      'http://127.0.0.1:3425/v1',
    );
    assert.equal(
      resolveMagpieOpenAiV1BaseUrl('http://127.0.0.1:3425/backend-api/codex'),
      'http://127.0.0.1:3425/v1',
    );
    assert.equal(resolveMagpieOpenAiV1BaseUrl('/relative/v1'), '/relative/v1');

    assert.equal(normalizeMagpieGatewayAddrToV1Url('   '), null);
    assert.equal(normalizeMagpieGatewayAddrToV1Url('127.0.0.1:3425'), 'http://127.0.0.1:3425/v1');
    assert.equal(normalizeMagpieGatewayAddrToV1Url('0.0.0.0:3425'), 'http://127.0.0.1:3425/v1');
    assert.equal(normalizeMagpieGatewayAddrToV1Url('[::]:3425'), 'http://127.0.0.1:3425/v1');
    assert.equal(
      normalizeMagpieGatewayAddrToV1Url('http://localhost:3425'),
      'http://localhost:3425/v1',
    );
    assert.equal(normalizeMagpieGatewayAddrToV1Url('https://remote.example.com:3425'), null);
    assert.equal(normalizeMagpieGatewayAddrToV1Url('ftp://127.0.0.1:3425'), null);
    assert.equal(normalizeMagpieGatewayAddrToV1Url('not valid :::'), null);
  });
});
