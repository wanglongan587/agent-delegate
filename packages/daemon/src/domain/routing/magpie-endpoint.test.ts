import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MagpieCatalogProbe } from '@agent-delegate/contracts';
import {
  DEFAULT_LOCAL_MAGPIE_API_KEY,
  isLoopbackEndpointUrl,
  isOpenAiV1BaseUrl,
  normalizeMagpieOpenAiBaseUrl,
  resolveOpenAiChatCompletionsUrl,
  resolveOpenAiEndpointApiKey,
  selectPreferredMagpieOpenAiBaseUrl,
} from './magpie-endpoint.js';

function makeCatalog(overrides: Partial<MagpieCatalogProbe> = {}): MagpieCatalogProbe {
  return {
    detected: true,
    gatewayReachable: false,
    endpointUrl: 'http://127.0.0.1:8787/v1',
    models: [],
    routingGroups: [],
    routingGroupDetails: [],
    providers: [],
    accounts: [],
    doubleRoutingHint: null,
    ...overrides,
  };
}

describe('domain/routing/magpie-endpoint', () => {
  it('detects IPv4, localhost, and IPv6 loopback URLs accurately', () => {
    assert.equal(isLoopbackEndpointUrl(' http://127.0.0.1:8787/v1 '), true);
    assert.equal(isLoopbackEndpointUrl('http://LOCALHOST:3000'), true);
    assert.equal(isLoopbackEndpointUrl('http://[::1]:8787/v1'), true);
    assert.equal(isLoopbackEndpointUrl('https://api.openai.com/v1'), false);
    assert.equal(isLoopbackEndpointUrl('not a url'), false);
    assert.equal(isLoopbackEndpointUrl(''), false);
  });

  it('normalizes valid and non-URL Magpie base paths into /v1 base URLs', () => {
    assert.equal(normalizeMagpieOpenAiBaseUrl('   '), '');
    assert.equal(normalizeMagpieOpenAiBaseUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
    assert.equal(
      normalizeMagpieOpenAiBaseUrl('http://127.0.0.1:8787/v1///'),
      'http://127.0.0.1:8787/v1',
    );
    assert.equal(
      normalizeMagpieOpenAiBaseUrl('http://127.0.0.1:8787/backend-api/codex'),
      'http://127.0.0.1:8787/v1',
    );
    assert.equal(
      normalizeMagpieOpenAiBaseUrl('http://127.0.0.1:8787/backend-api/codex/v1/responses/'),
      'http://127.0.0.1:8787/v1',
    );
    assert.equal(
      normalizeMagpieOpenAiBaseUrl('http://127.0.0.1:8787/v1/chat/completions'),
      'http://127.0.0.1:8787/v1',
    );
    assert.equal(
      normalizeMagpieOpenAiBaseUrl('http://127.0.0.1:8787/v1/responses'),
      'http://127.0.0.1:8787/v1',
    );
    assert.equal(normalizeMagpieOpenAiBaseUrl('/proxy/backend-api/codex/'), '/proxy/v1');
    assert.equal(normalizeMagpieOpenAiBaseUrl('/proxy/v1/responses/'), '/proxy/v1');
    assert.equal(normalizeMagpieOpenAiBaseUrl('/proxy/custom///'), '/proxy/custom');
  });

  it('identifies explicit OpenAI /v1 base URLs while rejecting /backend-api/codex paths', () => {
    assert.equal(isOpenAiV1BaseUrl(''), false);
    assert.equal(isOpenAiV1BaseUrl('http://127.0.0.1:8787/v1'), true);
    assert.equal(isOpenAiV1BaseUrl('http://127.0.0.1:8787/V1/'), true);
    assert.equal(isOpenAiV1BaseUrl('http://127.0.0.1:8787/backend-api/codex/v1'), false);
    assert.equal(isOpenAiV1BaseUrl('http://127.0.0.1:8787/custom'), false);
    assert.equal(isOpenAiV1BaseUrl('/local/v1/'), true);
    assert.equal(isOpenAiV1BaseUrl('/local/backend-api/codex/v1'), false);
    assert.equal(isOpenAiV1BaseUrl('/local/other'), false);
  });

  it('selects preferred Magpie OpenAI base URL across pi, opencode, and codex priority tiers', () => {
    assert.equal(selectPreferredMagpieOpenAiBaseUrl({}), null);
    assert.equal(
      selectPreferredMagpieOpenAiBaseUrl({
        piBaseUrl: '  ',
        opencodeBaseUrl: null,
        codexBaseUrl: '',
      }),
      null,
    );
    assert.equal(
      selectPreferredMagpieOpenAiBaseUrl({
        piBaseUrl: 'http://127.0.0.1:8787/custom',
        opencodeBaseUrl: 'http://127.0.0.1:8788/v1/',
        codexBaseUrl: 'http://127.0.0.1:8789/v1',
      }),
      'http://127.0.0.1:8788/v1',
    );
    assert.equal(
      selectPreferredMagpieOpenAiBaseUrl({
        piBaseUrl: 'http://127.0.0.1:8787/custom',
        codexBaseUrl: 'http://127.0.0.1:8789/v1/',
      }),
      'http://127.0.0.1:8789/v1',
    );
    assert.equal(
      selectPreferredMagpieOpenAiBaseUrl({
        piBaseUrl: 'http://127.0.0.1:8787/custom/',
        codexBaseUrl: 'http://127.0.0.1:8789/backend-api/codex',
      }),
      'http://127.0.0.1:8787/custom',
    );
    assert.equal(
      selectPreferredMagpieOpenAiBaseUrl({
        codexBaseUrl: 'http://127.0.0.1:8789/backend-api/codex',
      }),
      'http://127.0.0.1:8789/v1',
    );
  });

  it('resolves OpenAI chat completions URLs for full URLs, base URLs, and relative fallbacks', () => {
    assert.equal(resolveOpenAiChatCompletionsUrl('  '), '');
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787/backend-api/codex/responses'),
      'http://127.0.0.1:8787/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787/v1/responses///'),
      'http://127.0.0.1:8787/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787/v1/responses/extra'),
      'http://127.0.0.1:8787/v1/responses/extra',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787/custom/chat/completions///', {
        treatAsBaseUrl: true,
      }),
      'http://127.0.0.1:8787/custom/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787/chat/completions/extra'),
      'http://127.0.0.1:8787/chat/completions/extra',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787/v1///'),
      'http://127.0.0.1:8787/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787/v1/models'),
      'http://127.0.0.1:8787/v1/models',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787', { treatAsBaseUrl: true }),
      'http://127.0.0.1:8787/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787/gateway', { treatAsBaseUrl: true }),
      'http://127.0.0.1:8787/gateway/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787/route'),
      'http://127.0.0.1:8787/route',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('http://127.0.0.1:8787/'),
      'http://127.0.0.1:8787/',
    );

    assert.equal(
      resolveOpenAiChatCompletionsUrl('/proxy/backend-api/codex///'),
      '/proxy/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('/proxy/v1/responses///'),
      '/proxy/v1/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('/proxy/v1/responses/extra'),
      '/proxy/v1/responses/extra',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('/proxy/chat/completions///', { treatAsBaseUrl: true }),
      '/proxy/chat/completions',
    );
    assert.equal(
      resolveOpenAiChatCompletionsUrl('/proxy/chat/completions/extra'),
      '/proxy/chat/completions/extra',
    );
    assert.equal(resolveOpenAiChatCompletionsUrl('/proxy/v1///'), '/proxy/v1/chat/completions');
    assert.equal(resolveOpenAiChatCompletionsUrl('/proxy/v1/models'), '/proxy/v1/models');
    assert.equal(
      resolveOpenAiChatCompletionsUrl('/proxy', { treatAsBaseUrl: true }),
      '/proxy/chat/completions',
    );
    assert.equal(resolveOpenAiChatCompletionsUrl('/proxy/route'), '/proxy/route');
  });

  it('resolves bearer API keys with explicit override, loopback port/protocol matching, and default ports', () => {
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'https://api.openai.com/v1/chat/completions',
        explicitApiKey: '  sk-test  ',
        magpieCatalog: makeCatalog(),
      }),
      'sk-test',
    );
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'http://127.0.0.1:8787/v1/chat/completions',
        explicitApiKey: '   ',
        magpieCatalog: null,
      }),
      null,
    );
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'http://127.0.0.1:8787/v1/chat/completions',
        magpieCatalog: makeCatalog({ detected: false }),
      }),
      null,
    );
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'https://api.openai.com/v1/chat/completions',
        magpieCatalog: makeCatalog(),
      }),
      null,
    );
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'http://localhost:8787/v1/chat/completions',
        magpieCatalog: makeCatalog({ endpointUrl: 'http://127.0.0.1:8787/backend-api/codex' }),
      }),
      DEFAULT_LOCAL_MAGPIE_API_KEY,
    );
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'http://localhost/v1/chat/completions',
        magpieCatalog: makeCatalog({ endpointUrl: 'http://127.0.0.1:80/v1' }),
      }),
      DEFAULT_LOCAL_MAGPIE_API_KEY,
    );
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'https://localhost/v1/chat/completions',
        magpieCatalog: makeCatalog({ endpointUrl: 'https://127.0.0.1:443/v1' }),
      }),
      DEFAULT_LOCAL_MAGPIE_API_KEY,
    );
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'https://localhost:8787/v1/chat/completions',
        magpieCatalog: makeCatalog({ endpointUrl: 'http://127.0.0.1:8787/v1' }),
      }),
      null,
    );
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'http://localhost:9999/v1/chat/completions',
        magpieCatalog: makeCatalog({ endpointUrl: 'http://127.0.0.1:8787/v1' }),
      }),
      null,
    );
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'http://api.openai.com:8787/v1/chat/completions',
        magpieCatalog: makeCatalog({ endpointUrl: 'http://127.0.0.1:8787/v1' }),
      }),
      null,
    );
    assert.equal(
      resolveOpenAiEndpointApiKey({
        targetUrl: 'http://localhost:8787/v1/chat/completions',
        magpieCatalog: makeCatalog({ endpointUrl: 'http://remote.example.com:8787/v1' }),
      }),
      null,
    );
  });
});
