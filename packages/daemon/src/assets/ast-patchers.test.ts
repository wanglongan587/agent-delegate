import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { McpAssetServer } from '@agent-delegate/shared';
import * as tomlPatch from '@decimalturn/toml-patch';
import * as jsoncParser from 'jsonc-parser';
import { DaemonServiceError } from '../services/service-errors.js';
import {
  assertNoPlaintextSecrets,
  extractJsoncMcpServers,
  extractTomlMcpServers,
  patchJsoncMcpConfig,
  patchTomlMcpConfig,
} from './ast-patchers.js';

function makeServer(overrides: Partial<McpAssetServer> & { name: string }): McpAssetServer {
  return {
    id: `mcp_${overrides.name}`,
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem'],
    url: null,
    envKeys: [],
    bearerTokenEnvVar: null,
    lifecycle: 'stateless',
    scope: 'global',
    enabled: true,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  };
}

describe('ast-patchers', () => {
  describe('assertNoPlaintextSecrets', () => {
    it('allows legitimate --flag=value CLI arguments and ?k=v URL query strings', () => {
      assert.doesNotThrow(() =>
        assertNoPlaintextSecrets({
          name: 'local-cli',
          transport: 'stdio',
          command: 'node',
          args: ['server.js', '--port=8080', '--transport=stdio', '--mode=read-only'],
          url: null,
          envKeys: ['DEMO_API_KEY'],
          bearerTokenEnvVar: null,
        }),
      );

      assert.doesNotThrow(() =>
        assertNoPlaintextSecrets({
          name: 'remote-hub',
          transport: 'streamable_http',
          command: null,
          args: [],
          url: 'https://mcp.example.com/endpoint?tools=on_demand&version=2',
          envKeys: [],
          bearerTokenEnvVar: 'HUB_BEARER_TOKEN',
        }),
      );
    });

    it('rejects literal secret tokens, control characters, and embedded URL credentials', () => {
      assert.throws(
        () =>
          assertNoPlaintextSecrets({
            name: 'bad-sk',
            transport: 'stdio',
            command: 'node',
            args: ['--token', 'sk-1234567890abcdef1234'],
            url: null,
            envKeys: [],
            bearerTokenEnvVar: null,
          }),
        (err) => err instanceof DaemonServiceError && err.code === 'VALIDATION_ERROR',
      );

      assert.throws(
        () =>
          assertNoPlaintextSecrets({
            name: 'bad-ghp',
            transport: 'stdio',
            command: 'ghp_1234567890abcdefghij123456',
            args: [],
            url: null,
            envKeys: [],
            bearerTokenEnvVar: null,
          }),
        (err) => err instanceof DaemonServiceError && err.code === 'VALIDATION_ERROR',
      );

      assert.throws(
        () =>
          assertNoPlaintextSecrets({
            name: 'bad-url-bearer',
            transport: 'streamable_http',
            command: null,
            args: [],
            url: 'https://example.com/mcp',
            envKeys: ['bad-key'],
            bearerTokenEnvVar: null,
          }),
        (err) => err instanceof DaemonServiceError && err.code === 'VALIDATION_ERROR',
      );

      assert.throws(
        () =>
          assertNoPlaintextSecrets({
            name: 'bad-ctrl',
            transport: 'stdio',
            command: 'node\x00evil',
            args: [],
            url: null,
            envKeys: [],
            bearerTokenEnvVar: null,
          }),
        (err) => err instanceof DaemonServiceError && err.code === 'VALIDATION_ERROR',
      );

      assert.throws(
        () =>
          assertNoPlaintextSecrets({
            name: 'bad-userinfo',
            transport: 'streamable_http',
            command: null,
            args: [],
            url: 'https://user:secretpass@example.com/mcp',
            envKeys: [],
            bearerTokenEnvVar: null,
          }),
        (err) => err instanceof DaemonServiceError && err.code === 'VALIDATION_ERROR',
      );
    });
  });

  describe('patchJsoncMcpConfig & extractJsoncMcpServers', () => {
    it('preserves comments, trailing commas, unrelated keys, and unmanaged mcp entries in opencode.jsonc', () => {
      const existingJsonc = `{
  // Top-level OpenCode schema & theme
  "$schema": "https://opencode.ai/config.json",
  "model": "anthropic/claude-sonnet-4-5",
  "theme": "warm-ivory",
  /* User's unmanaged MCP server */
  "mcp": {
    "unmanaged-ext": {
      "type": "local",
      "command": ["uvx", "mcp-server-git"],
      "enabled": true,
    },
  },
}
`;
      const managed = makeServer({
        name: 'github',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github', '--port=8080'],
        envKeys: ['GITHUB_TOKEN'],
      });
      const remote = makeServer({
        name: 'remote-docs',
        transport: 'streamable_http',
        command: null,
        args: [],
        url: 'https://docs.example.com/mcp?tools=on_demand',
        bearerTokenEnvVar: 'DOCS_TOKEN',
      });

      const patched = patchJsoncMcpConfig(existingJsonc, [managed, remote], 'opencode');
      assert.match(patched, /\/\/ Top-level OpenCode schema & theme/);
      assert.match(patched, /\/\* User's unmanaged MCP server \*\//);
      assert.match(patched, /"theme": "warm-ivory"/);
      assert.match(patched, /"unmanaged-ext"/);
      assert.match(patched, /"\{env:GITHUB_TOKEN\}"/);
      assert.match(patched, /"Bearer \{env:DOCS_TOKEN\}"/);

      const parsed = jsoncParser.parse(patched, [], { allowTrailingComma: true }) as Record<
        string,
        any
      >;
      assert.equal(parsed['model'], 'anthropic/claude-sonnet-4-5');
      assert.deepEqual(parsed['mcp']['unmanaged-ext'], {
        type: 'local',
        command: ['uvx', 'mcp-server-git'],
        enabled: true,
      });
      assert.deepEqual(parsed['mcp']['github'], {
        type: 'local',
        command: ['npx', '-y', '@modelcontextprotocol/server-github', '--port=8080'],
        environment: { GITHUB_TOKEN: '{env:GITHUB_TOKEN}' },
        enabled: true,
      });
      assert.deepEqual(parsed['mcp']['remote-docs'], {
        type: 'remote',
        url: 'https://docs.example.com/mcp?tools=on_demand',
        headers: { Authorization: 'Bearer {env:DOCS_TOKEN}' },
        enabled: true,
      });

      // Disabling a managed server removes only that server without touching unmanaged-ext
      const afterDisable = patchJsoncMcpConfig(
        patched,
        [makeServer({ ...managed, enabled: false }), remote],
        'opencode',
      );
      const parsedAfterDisable = jsoncParser.parse(afterDisable, [], {
        allowTrailingComma: true,
      }) as Record<string, any>;
      assert.equal(parsedAfterDisable['mcp']['github'], undefined);
      assert.ok(parsedAfterDisable['mcp']['unmanaged-ext']);
      assert.ok(parsedAfterDisable['mcp']['remote-docs']);
    });

    it('patches mcpServers with ${ENV_VAR} syntax for claude-code / cursor / pi / antigravity', () => {
      const existing = `{
  // Keep user settings
  "autoUpdaterStatus": "disabled",
  "mcpServers": {
    "custom-local": { "command": "node", "args": ["custom.js"] }
  }
}
`;
      const srv = makeServer({
        name: 'linear',
        transport: 'streamable_http',
        command: null,
        args: [],
        url: 'https://mcp.linear.app/sse',
        bearerTokenEnvVar: 'LINEAR_API_KEY',
      });

      const patched = patchJsoncMcpConfig(existing, [srv], 'claude-code');
      assert.match(patched, /\/\/ Keep user settings/);
      const parsed = jsoncParser.parse(patched, [], { allowTrailingComma: true }) as Record<
        string,
        any
      >;
      assert.equal(parsed['autoUpdaterStatus'], 'disabled');
      assert.ok(parsed['mcpServers']['custom-local']);
      assert.deepEqual(parsed['mcpServers']['linear'], {
        type: 'http',
        url: 'https://mcp.linear.app/sse',
        headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' },
      });
    });

    it('rejects invalid existing JSONC syntax rather than clobbering config', () => {
      const broken = '{ "mcpServers": { "broken": ';
      assert.throws(
        () => patchJsoncMcpConfig(broken, [makeServer({ name: 'test' })], 'cursor'),
        (err) => err instanceof DaemonServiceError && err.code === 'VALIDATION_ERROR',
      );
    });

    it('extractJsoncMcpServers masks plaintext secrets instead of returning raw tokens', () => {
      const external = `{
  "mcpServers": {
    "leaky": {
      "command": "node",
      "args": ["mcp.js"],
      "env": {
        "OPENAI_API_KEY": "sk-supersecretkey1234567890"
      }
    },
    "remote-leaky": {
      "url": "https://api.example.com/mcp",
      "headers": {
        "Authorization": "Bearer real_literal_token_value_12345"
      }
    }
  }
}
`;
      const drafts = extractJsoncMcpServers(external, 'cursor');
      assert.equal(drafts.length, 2);
      assert.deepEqual(drafts[0]!.envKeys, ['OPENAI_API_KEY']);
      assert.equal(drafts[0]!.detectedPlaintextSecrets.length, 1);
      assert.equal(drafts[1]!.bearerTokenEnvVar, 'API_BEARER_TOKEN');
      assert.equal(drafts[1]!.detectedPlaintextSecrets.length, 1);
      const serialized = JSON.stringify(drafts);
      assert.ok(!serialized.includes('sk-supersecretkey1234567890'));
      assert.ok(!serialized.includes('real_literal_token_value_12345'));
    });
  });

  describe('patchTomlMcpConfig & extractTomlMcpServers', () => {
    it('preserves comments, unrelated sections, and unmanaged servers in Codex config.toml', () => {
      const existingToml = `# Codex global settings
model = "gpt-5"

[models]
default = "gpt-5"

# Preserve unmanaged server
[mcp_servers.user_custom]
command = "python"
args = ["-m", "my_mcp"]
`;
      const srv = makeServer({
        name: 'demo-stdio',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'demo-mcp', '--mode=fast'],
        envKeys: ['DEMO_API_KEY'],
      });
      const httpSrv = makeServer({
        name: 'demo-http',
        transport: 'streamable_http',
        command: null,
        args: [],
        url: 'https://hub.example.com/mcp?v=1',
        bearerTokenEnvVar: 'HUB_TOKEN',
      });

      const patched = patchTomlMcpConfig(existingToml, [srv, httpSrv]);
      assert.match(patched, /# Codex global settings/);
      assert.match(patched, /# Preserve unmanaged server/);
      assert.match(patched, /\[models\]/);
      assert.ok(!patched.includes('sk-'));

      const parsed = tomlPatch.parse(patched) as Record<string, any>;
      assert.equal(parsed['model'], 'gpt-5');
      assert.deepEqual({ ...parsed['models'] }, { default: 'gpt-5' });
      assert.deepEqual({ ...parsed['mcp_servers']['user_custom'] }, {
        command: 'python',
        args: ['-m', 'my_mcp'],
      });
      assert.deepEqual({ ...parsed['mcp_servers']['demo-stdio'] }, {
        command: 'npx',
        args: ['-y', 'demo-mcp', '--mode=fast'],
        env_vars: ['DEMO_API_KEY'],
      });
      assert.deepEqual({ ...parsed['mcp_servers']['demo-http'] }, {
        url: 'https://hub.example.com/mcp?v=1',
        bearer_token_env_var: 'HUB_TOKEN',
      });

      const extracted = extractTomlMcpServers(patched);
      assert.equal(extracted.length, 3);
      const demoDraft = extracted.find((d) => d.name === 'demo-stdio');
      assert.deepEqual(demoDraft?.envKeys, ['DEMO_API_KEY']);
    });

    it('rejects invalid TOML syntax', () => {
      assert.throws(
        () => patchTomlMcpConfig('[mcp_servers\nbroken = ', [makeServer({ name: 'x' })]),
        (err) => err instanceof DaemonServiceError && err.code === 'VALIDATION_ERROR',
      );
    });
  });
});
