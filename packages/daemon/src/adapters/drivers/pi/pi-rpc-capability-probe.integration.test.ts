import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DRIVER_CAPABILITIES,
  DriverRunDetailResponseSchema,
} from '@agent-delegate/contracts';
import { FAKE_PI, createDriverHarnessWith, type HarnessOptions } from '@agent-delegate/test-kit';
import { getStartupToolPolicy } from '../core/index.js';
import { buildPiRpcArgs, buildPiTurnPlan } from './pi-config-injector.js';
import { PiDriver, PI_DRIVER_CAPABILITIES } from './pi-driver.js';
import {
  certifyPiRpc,
  parseRpcHelp,
  PiRpcCertificationCache,
  type CertifyPiRpcOptions,
  type PiRpcCertification,
} from './pi-rpc-capability-probe.js';
import {
  materializeVerifiedAsset,
  PI_APPROVAL_HOOK_SHA256,
  PI_SELFTEST_EXTENSION_SHA256,
  PiAssetIntegrityError,
  resolvePiAssetPath,
  sha256Hex,
} from './pi-rpc-assets.js';
import { initializeStateRoot } from '../../../config/index.js';
import { SqliteStore } from '../../sqlite/index.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import { ProcessSupervisor } from '../../supervisor/index.js';
import { PermissionBroker } from '../core/permission-broker.js';
import { McpPermissionServer } from '../core/mcp-permission-server.js';

function createHarness(prefix: string, opts?: HarnessOptions) {
  return createDriverHarnessWith(
    {
      initializeStateRoot,
      createMemoryStore: () => new SqliteStore({ dbPath: ':memory:' }),
      createSupervisor: (args) => new ProcessSupervisor(args),
      createBroker: ({ repository, onPermissionRequested }) =>
        new PermissionBroker({
          repository,
          onEvent: (ev) => {
            if (ev.type === 'permission_requested') onPermissionRequested(ev.requestId);
          },
        }),
      createMounter: (args) => new SessionOverlay(args),
      createMcpServer: (args) => new McpPermissionServer(args),
    },
    prefix,
    opts,
  );
}
type Harness = Awaited<ReturnType<typeof createHarness>>;

const T = { timeout: 90_000 };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_PI_DIR = path.resolve(HERE, '../../../../src/adapters/drivers/pi');

function rpcEnv(h: Harness, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...h.env, FAKE_PI_RPC: '1', ...extra };
}

async function certify(
  h: Harness,
  over: Partial<CertifyPiRpcOptions> & { env?: NodeJS.ProcessEnv } = {},
): Promise<PiRpcCertification> {
  return certifyPiRpc({
    supervisor: h.supervisor,
    binary: FAKE_PI,
    env: over.env ?? rpcEnv(h),
    budgetMs: 12_000,
    ...over,
  });
}

function writeScript(h: Harness, script: unknown): string {
  const f = path.join(h.tmp, `selftest-script-${String(Math.random()).slice(2, 8)}.json`);
  fs.writeFileSync(f, JSON.stringify(script));
  return f;
}

describe('T08 offline RPC self-test (certifyPiRpc against fake-pi)', () => {
  it(
    'all steps succeed → certified (hook + selftest extension are the pinned assets)',
    T,
    async () => {
      const h = await createHarness('ad-pi-probe-');
      try {
        const cert = await certify(h);
        assert.equal(cert.certified, true, cert.reasons.join('; '));
        assert.equal(
          cert.mcpSupported,
          true,
          'fake-pi with builtin:mcp advertises mcpSupported=true',
        );
        assert.equal(cert.flags.noContextFiles, true);
        assert.equal(cert.flags.noApprove, true);
        assert.equal(cert.flags.builtinMcp, true);
        const spec = h.supervisor.specs.find((s) => (s.runId ?? '').startsWith('pi_selftest_'));
        assert.ok(spec, 'self-test process went through the supervisor');
        const args = [...(spec.args ?? [])];
        for (const must of ['--mode', 'rpc', '-ne', '-ns', '-np', '-e']) {
          assert.ok(args.includes(must), `argv has ${must}`);
        }
        assert.equal(args.includes('--no-mcp'), false, 'builtin:mcp self-test omits --no-mcp');
        const extArgs = args.flatMap((a, i) => (a === '-e' ? [args[i + 1]!] : []));
        assert.equal(
          extArgs[0],
          'builtin:mcp',
          'self-test loads builtin:mcp before the approval hook',
        );
        const hookArg = extArgs[1]!;
        assert.match(
          hookArg,
          /ad-pi-selftest-[^/\\]+[/\\]assets[/\\]approval-hook\.mjs$/,
          'self-test materializes private verified hook copy',
        );
        assert.equal(
          fs.existsSync(hookArg),
          false,
          'self-test cleans up its temporary asset dir after completion',
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it('self-test env: PI_OFFLINE=1, temp HOME, no credentials, no legacy switch', T, async () => {
    const h = await createHarness('ad-pi-probe-');
    try {
      const env = rpcEnv(h, {
        OPENAI_API_KEY: 'sk-secret',
        ANTHROPIC_AUTH_TOKEN: 'tok',
        AGENT_DELEGATE_DAEMON_TOKEN: 'dtok',
        AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1',
      });
      const cert = await certify(h, { env });
      assert.equal(cert.certified, true, cert.reasons.join('; '));
      const spec = h.supervisor.specs.find((s) => (s.runId ?? '').startsWith('pi_selftest_'))!;
      const childEnv = spec.env!;
      assert.equal(childEnv['PI_OFFLINE'], '1');
      for (const key of Object.keys(childEnv)) {
        assert.equal(
          /(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i.test(key),
          false,
          `credential-like key leaked: ${key}`,
        );
      }
      assert.equal(childEnv['AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE'], undefined);
      assert.ok(String(childEnv['HOME']).includes('ad-pi-selftest-'));
      assert.ok(String(childEnv['PI_CODING_AGENT_DIR']).includes('ad-pi-selftest-'));
    } finally {
      await h.cleanup();
    }
  });

  it(
    'network: a counting sentinel sees 0 connections offline, and ≥1 in the positive control (the observer works)',
    T,
    async () => {
      const h = await createHarness('ad-pi-probe-');
      let hits = 0;
      const server = net.createServer((s) => {
        hits += 1;
        s.destroy();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as net.AddressInfo).port;
      const sentinel = `http://127.0.0.1:${String(port)}`;
      try {
        const env = rpcEnv(h, { FAKE_PI_ATTEMPT_NETWORK: '1' });
        const offline = await certify(h, { env, networkSentinelUrl: sentinel });
        assert.equal(offline.certified, true, offline.reasons.join('; '));
        assert.equal(hits, 0, 'PI_OFFLINE=1 self-test made zero network attempts');
        // Positive control: the same fake, offline guard removed through the test-only seam.
        await certify(h, { env, networkSentinelUrl: sentinel, extraEnv: { PI_OFFLINE: '0' } });
        assert.ok(hits >= 1, 'the sentinel observes a connection attempt when offline mode is off');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await h.cleanup();
      }
    },
  );

  const failures: Array<{
    name: string;
    env?: (h: Harness) => NodeJS.ProcessEnv;
    opts?: Partial<CertifyPiRpcOptions>;
    expect: RegExp;
    spawns: boolean;
  }> = [
    {
      name: 'binary without RPC support (help lacks rpc/-e/-ns) → not certified, self-test never spawned',
      env: (h) => ({ ...h.env }),
      expect: /does not advertise/,
      spawns: false,
    },
    {
      name: 'hook never reports ready (extension not loaded)',
      env: (h) =>
        rpcEnv(h, { FAKE_PI_RPC_SCRIPT: writeScript(h, { options: { skipExtensions: true } }) }),
      expect: /no ready/,
      spawns: true,
    },
    {
      name: 'get_state sessionFile mismatch',
      env: (h) =>
        rpcEnv(h, {
          FAKE_PI_RPC_SCRIPT: writeScript(h, {
            options: { sessionFileOverride: path.join(os.tmpdir(), 'nope', 'x.jsonl') },
          }),
        }),
      expect: /sessionFile/,
      spawns: true,
    },
    {
      name: 'no get_state model',
      env: (h) =>
        rpcEnv(h, { FAKE_PI_RPC_SCRIPT: writeScript(h, { options: { omitModel: true } }) }),
      expect: /model/,
      spawns: true,
    },
    {
      name: 'agent_settled never arrives → bounded by the budget',
      env: (h) =>
        rpcEnv(h, { FAKE_PI_RPC_SCRIPT: writeScript(h, { options: { suppressSettled: true } }) }),
      opts: { budgetMs: 3_000 },
      expect: /budget|exited early/,
      spawns: true,
    },
  ];
  for (const f of failures) {
    it(`fails closed: ${f.name}`, T, async () => {
      const h = await createHarness('ad-pi-probe-');
      try {
        const started = Date.now();
        const cert = await certify(h, { env: f.env!(h), ...(f.opts ?? {}) });
        assert.equal(cert.certified, false);
        assert.ok(f.expect.test(cert.reasons.join(' | ')), cert.reasons.join(' | '));
        assert.ok(Date.now() - started < 20_000, 'bounded');
        const spawned = h.supervisor.specs.some((s) => (s.runId ?? '').startsWith('pi_selftest_'));
        assert.equal(spawned, f.spawns);
        for (const hnd of h.supervisor.handles) {
          if (hnd.pid !== null) {
            await new Promise((r) => setTimeout(r, 50));
          }
        }
      } finally {
        await h.cleanup();
      }
    });
  }

  it(
    'certified RPC without builtin:mcp keeps mcpSupported=false and runs self-test with --no-mcp',
    T,
    async () => {
      const h = await createHarness('ad-pi-probe-');
      try {
        const cert = await certify(h, { env: rpcEnv(h, { FAKE_PI_NO_BUILTIN_MCP: '1' }) });
        assert.equal(cert.certified, true, cert.reasons.join('; '));
        assert.equal(cert.mcpSupported, false);
        assert.equal(cert.flags.builtinMcp, false);
        const spec = h.supervisor.specs.find((s) => (s.runId ?? '').startsWith('pi_selftest_'))!;
        const args = [...(spec.args ?? [])];
        assert.equal(args.includes('--no-mcp'), true);
        assert.equal(args.includes('builtin:mcp'), false);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('help parsing: required flags missing are listed; optional -nc/-na/builtinMcp only set flags', () => {
    const none = parseRpcHelp('Usage: pi\n  --mode <m>\n  --session <p>');
    assert.ok(none.missing.length > 0);
    const full = parseRpcHelp(
      [
        '--mode <rpc|json>',
        '--session <p>',
        '-ne, --no-extensions',
        '--no-mcp',
        '-e, --extension <p>',
        '-ns, --no-skills',
        '-np, --no-prompt-templates',
        '--skill <p>',
        'rpc',
      ].join('\n'),
    );
    assert.deepEqual(full.missing, []);
    assert.equal(full.flags.noContextFiles, false);
    assert.equal(full.flags.noApprove, false);
    assert.equal(full.flags.builtinMcp, false);
    const withMcp = parseRpcHelp(
      [
        'pi mcp <command>',
        '--mode <rpc|json>',
        '--session <p>',
        '-ne, --no-extensions',
        '--no-mcp',
        '-e, --extension <p> Load builtin:<name>',
        '-ns, --no-skills',
        '-np, --no-prompt-templates',
        '--skill <p>',
        'rpc',
      ].join('\n'),
    );
    assert.deepEqual(withMcp.missing, []);
    assert.equal(withMcp.flags.builtinMcp, true);
  });
});

describe('T08 certification cache is content-addressed', () => {
  function makeBin(dir: string, body: string, mtimeOffsetSec: number): string {
    const file = path.join(dir, 'fake-bin.js');
    fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
    const when = new Date(Date.now() + mtimeOffsetSec * 1000);
    fs.utimesSync(file, when, when);
    return file;
  }

  it(
    'same content → one self-test; content changed with the SAME size → re-certified',
    T,
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-pi-cache-'));
      try {
        let calls = 0;
        const cache = new PiRpcCertificationCache(async () => {
          calls += 1;
          return {
            certified: true,
            mcpSupported: true,
            reasons: [],
            key: `k${String(calls)}`,
            flags: { noContextFiles: true, noApprove: true, builtinMcp: true },
            version: null,
            durationMs: 0,
          };
        });
        const sup = {
          spawnManaged: async () => {
            throw new Error('unused');
          },
        };
        const opts = (bin: string): CertifyPiRpcOptions => ({
          supervisor: sup,
          binary: bin,
          env: { ...process.env },
        });
        const bin = makeBin(dir, 'console.log("aaaa");', 0);
        await cache.get(opts(bin));
        await cache.get(opts(bin));
        assert.equal(calls, 1, 'cached');
        makeBin(dir, 'console.log("bbbb");', 10); // same byte size, different bytes, newer mtime
        assert.equal(fs.statSync(bin).size, fs.statSync(bin).size);
        await cache.get(opts(bin));
        assert.equal(calls, 2, 'content change invalidates the cache');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('failed certification is cached (no self-test storm) for the same content', T, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-pi-cache-'));
    try {
      let calls = 0;
      const cache = new PiRpcCertificationCache(async () => {
        calls += 1;
        return {
          certified: false,
          mcpSupported: false,
          reasons: ['nope'],
          key: null,
          flags: { noContextFiles: false, noApprove: false, builtinMcp: false },
          version: null,
          durationMs: 0,
        };
      });
      const bin = makeBin(dir, 'console.log(1);', 0);
      const o: CertifyPiRpcOptions = {
        supervisor: {
          spawnManaged: async () => {
            throw new Error('x');
          },
        },
        binary: bin,
        env: { ...process.env },
      };
      await cache.get(o);
      await cache.get(o);
      assert.equal(calls, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('T15 assets and isolation arguments', () => {
  it('pinned hashes equal the bytes of the src AND the built (dist) hook/self-test files', () => {
    for (const [name, sha] of [
      ['approval-hook.mjs', PI_APPROVAL_HOOK_SHA256],
      ['selftest-extension.mjs', PI_SELFTEST_EXTENSION_SHA256],
    ] as const) {
      assert.equal(sha256Hex(fs.readFileSync(resolvePiAssetPath(name))), sha, `${name} (resolved)`);
      assert.equal(sha256Hex(fs.readFileSync(path.join(SRC_PI_DIR, name))), sha, `${name} (src)`);
    }
  });

  it('production hook has no imports/requires (no Pi SDK runtime dependency)', () => {
    const src = fs.readFileSync(path.join(SRC_PI_DIR, 'approval-hook.mjs'), 'utf8');
    assert.equal(/^\s*import\s/m.test(src), false);
    assert.equal(/\brequire\s*\(/.test(src), false);
    assert.equal(/\bimport\s*\(/.test(src), false);
    // tool_call is registered before session_start (ready is only announced once the gate exists).
    assert.ok(src.indexOf("pi.on('tool_call'") < src.indexOf("pi.on('session_start'"));
  });

  it('tampered source → integrity error, nothing materialized', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-pi-asset-'));
    try {
      const tampered = path.join(dir, 'approval-hook.mjs');
      fs.writeFileSync(
        tampered,
        `${fs.readFileSync(path.join(SRC_PI_DIR, 'approval-hook.mjs'), 'utf8')}\n// x\n`,
      );
      const priv = path.join(dir, 'priv');
      assert.throws(
        () =>
          materializeVerifiedAsset({
            name: 'approval-hook.mjs',
            privateDir: priv,
            sourcePath: tampered,
          }),
        PiAssetIntegrityError,
      );
      assert.equal(fs.existsSync(path.join(priv, 'approval-hook.mjs')), false);
      const ok = materializeVerifiedAsset({ name: 'approval-hook.mjs', privateDir: priv });
      assert.equal(sha256Hex(fs.readFileSync(ok)), PI_APPROVAL_HOOK_SHA256);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('buildPiRpcArgs: isolation flags are unconditional; enableMcp swaps --no-mcp for -e builtin:mcp before hook', () => {
    const req = {
      runId: 'r',
      sessionId: 's',
      prompt: 'p',
      sandboxDir: path.join(os.tmpdir(), 'sbx'),
      trustMode: 'strict' as const,
      skillPaths: [
        path.join(os.tmpdir(), 'skills', 'one'),
        path.join(os.tmpdir(), 'skills', 'two', 'SKILL.md'),
      ],
    };
    const plan = buildPiTurnPlan(req, { env: {} });
    const hook = path.join(os.tmpdir(), 'priv', 'approval-hook.mjs');
    for (const flags of [
      { noContextFiles: true, noApprove: true, builtinMcp: true },
      { noContextFiles: false, noApprove: false, builtinMcp: false },
    ]) {
      const args = buildPiRpcArgs(req, plan, flags, hook);
      assert.deepEqual(args.slice(0, 4), ['--mode', 'rpc', '--session', plan.sessionPath]);
      for (const must of ['-ne', '--no-mcp', '-ns', '-np']) {
        assert.ok(args.includes(must), `missing ${must}`);
      }
      assert.equal(args[args.indexOf('-e') + 1], hook);
      assert.equal(args.includes('-nc'), flags.noContextFiles);
      assert.equal(args.includes('-na'), flags.noApprove);
      const skills = args.flatMap((a, i) => (a === '--skill' ? [args[i + 1]!] : []));
      assert.deepEqual(skills, [
        path.join(os.tmpdir(), 'skills', 'one', 'SKILL.md'),
        path.join(os.tmpdir(), 'skills', 'two', 'SKILL.md'),
      ]);
      assert.equal(args.includes('--mode') && args[args.indexOf('--mode') + 1] === 'rpc', true);
    }

    const mcpArgs = buildPiRpcArgs(
      req,
      plan,
      { noContextFiles: true, noApprove: true, builtinMcp: true },
      hook,
      { enableMcp: true },
    );
    assert.equal(mcpArgs.includes('--no-mcp'), false);
    const extArgs = mcpArgs.flatMap((a, i) => (a === '-e' ? [mcpArgs[i + 1]!] : []));
    assert.deepEqual(extArgs, ['builtin:mcp', hook]);

    const roPolicy = getStartupToolPolicy({
      readOnly: true,
      allowedMcpTools: [
        'list_roster_agents',
        'mcp__agent_delegate__list_roster_agents',
        'mcp__agent_delegate__approve_tool',
      ],
    });
    assert.deepEqual(roPolicy.piToolsFlag, [
      '--tools',
      'read,grep,find,ls,mcp__agent_delegate__list_roster_agents',
    ]);

    const roMcpReq = {
      ...req,
      readOnly: true,
      allowedMcpTools: [
        'read_review_file',
        'mcp__agent-delegate__read_review_file',
        'mcp__agent_delegate__read_review_file',
      ],
    };
    const roPlan = buildPiTurnPlan(roMcpReq, { env: {} });
    assert.equal(roPlan.args.includes('--no-mcp'), true);
    assert.equal(roPlan.args[roPlan.args.indexOf('--tools') + 1], 'read,grep,find,ls');

    const roRpcNoMcp = buildPiRpcArgs(
      roMcpReq,
      roPlan,
      { noContextFiles: true, noApprove: true, builtinMcp: true },
      hook,
      { enableMcp: false },
    );
    assert.equal(roRpcNoMcp.includes('--no-mcp'), true);
    assert.equal(roRpcNoMcp[roRpcNoMcp.indexOf('--tools') + 1], 'read,grep,find,ls');

    const roRpcWithMcp = buildPiRpcArgs(
      roMcpReq,
      roPlan,
      { noContextFiles: true, noApprove: true, builtinMcp: true },
      hook,
      { enableMcp: true },
    );
    assert.equal(roRpcWithMcp.includes('--no-mcp'), false);
    assert.deepEqual(
      roRpcWithMcp.flatMap((a, i) => (a === '-e' ? [roRpcWithMcp[i + 1]!] : [])),
      ['builtin:mcp', hook],
    );
    assert.equal(
      roRpcWithMcp[roRpcWithMcp.indexOf('--tools') + 1],
      'read,grep,find,ls,mcp__agent-delegate__read_review_file,mcp__agent_delegate__read_review_file',
    );
  });
});

describe('T23 capabilities are per binary and API schema keeps executionMode', () => {
  it(
    'three probes (RPC+MCP vs RPC-only vs uncertified) return independent, frozen capability objects',
    T,
    async () => {
      const h = await createHarness('ad-pi-caps-');
      try {
        const withRpc = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: rpcEnv(h),
        });
        const withRpcPool = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: rpcEnv(h),
          persistentSessionPool: true,
        });
        const withRpcNoMcp = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: rpcEnv(h, { FAKE_PI_NO_BUILTIN_MCP: '1' }),
        });
        const withoutRpcPool = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: h.env,
          persistentSessionPool: true,
        });
        const withoutRpc = new PiDriver({ supervisor: h.supervisor, broker: h.broker, env: h.env });
        const a = await withRpc.probe({
          env: rpcEnv(h),
          userHomeDir: path.join(h.tmp, 'home'),
          cwd: h.tmp,
          timeoutMs: 20_000,
        });
        const aPool = await withRpcPool.probe({
          env: rpcEnv(h),
          userHomeDir: path.join(h.tmp, 'home'),
          cwd: h.tmp,
          timeoutMs: 20_000,
        });
        const aNoMcp = await withRpcNoMcp.probe({
          env: rpcEnv(h, { FAKE_PI_NO_BUILTIN_MCP: '1' }),
          userHomeDir: path.join(h.tmp, 'home'),
          cwd: h.tmp,
          timeoutMs: 20_000,
        });
        const bPool = await withoutRpcPool.probe({
          env: h.env,
          userHomeDir: path.join(h.tmp, 'home'),
          cwd: h.tmp,
          timeoutMs: 20_000,
        });
        const b = await withoutRpc.probe({
          env: h.env,
          userHomeDir: path.join(h.tmp, 'home'),
          cwd: h.tmp,
          timeoutMs: 20_000,
        });
        assert.equal(a.capabilities.interactiveApproval, true);
        assert.equal(a.capabilities.mcpStdio, true);
        assert.equal(a.capabilities.mcpStreamableHttp, true);
        assert.equal(
          a.capabilities.persistentProcess,
          false,
          'persistentSessionPool=false keeps persistentProcess false',
        );
        assert.equal(aPool.capabilities.interactiveApproval, true);
        assert.equal(aPool.capabilities.mcpStdio, true);
        assert.equal(aPool.capabilities.mcpStreamableHttp, true);
        assert.equal(
          aPool.capabilities.persistentProcess,
          true,
          'certified + persistentSessionPool=true enables persistentProcess per-binary',
        );
        assert.equal(aNoMcp.capabilities.interactiveApproval, true);
        assert.equal(aNoMcp.capabilities.mcpStdio, false);
        assert.equal(aNoMcp.capabilities.mcpStreamableHttp, false);
        assert.equal(bPool.capabilities.interactiveApproval, false);
        assert.equal(
          bPool.capabilities.persistentProcess,
          false,
          'uncertified binary keeps persistentProcess false even with persistentSessionPool=true',
        );
        assert.equal(b.capabilities.interactiveApproval, false);
        assert.notEqual(a.capabilities, b.capabilities);
        assert.notEqual(aPool.capabilities, PI_DRIVER_CAPABILITIES);
        assert.notEqual(a.capabilities, PI_DRIVER_CAPABILITIES);
        assert.equal(Object.isFrozen(a.capabilities), true);
        assert.equal(Object.isFrozen(aPool.capabilities), true);
        for (const c of [bPool.capabilities, b.capabilities]) {
          assert.equal(c.mcpStdio, false);
          assert.equal(c.mcpStreamableHttp, false);
        }
        assert.equal(b.capabilities.persistentProcess, false);
        assert.equal(
          DEFAULT_DRIVER_CAPABILITIES.pi.interactiveApproval,
          false,
          'shared default is never flipped',
        );
        assert.equal(
          DEFAULT_DRIVER_CAPABILITIES.pi.mcpStdio,
          false,
          'shared default mcpStdio stays false',
        );
        assert.equal(
          DEFAULT_DRIVER_CAPABILITIES.pi.mcpStreamableHttp,
          false,
          'shared default mcpStreamableHttp stays false',
        );
        assert.equal(
          DEFAULT_DRIVER_CAPABILITIES.pi.persistentProcess,
          false,
          'shared default persistentProcess stays false',
        );
        assert.equal(PI_DRIVER_CAPABILITIES.interactiveApproval, false);
        assert.equal(PI_DRIVER_CAPABILITIES.persistentProcess, false);
        assert.equal(withRpc.capabilities.interactiveApproval, false);
        assert.equal(
          withRpcPool.capabilities.persistentProcess,
          false,
          'instance default caps untouched until probe',
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it('DriverRunDetailResponseSchema keeps executionMode and still parses old payloads', () => {
    const base = {
      runId: 'r1',
      sessionId: 's1',
      adapterId: 'pi',
      status: 'completed',
      nativeSessionId: null,
      processRunId: null,
      logPath: null,
      stderrPath: null,
      events: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    };
    assert.equal(
      DriverRunDetailResponseSchema.parse({ ...base, executionMode: 'rpc-hook' }).executionMode,
      'rpc-hook',
    );
    assert.equal(
      DriverRunDetailResponseSchema.parse({
        ...base,
        executionMode: 'json-legacy',
        executionDiagnostic: 'd',
      }).executionDiagnostic,
      'd',
    );
    assert.equal(DriverRunDetailResponseSchema.parse(base).executionMode, undefined);
    assert.throws(() => DriverRunDetailResponseSchema.parse({ ...base, executionMode: 'turbo' }));
  });

  it(
    'warm certification cache + free session lock keeps same-tick spawn semantics for no-mounter abort',
    T,
    async () => {
      const h = await createHarness('ad-pi-warm-');
      try {
        const driver = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: h.env,
          rpcCertifier: async () => ({
            certified: false,
            mcpSupported: false,
            key: 'stub-warm',
            version: null,
            flags: { noContextFiles: false, noApprove: false, builtinMcp: false },
            reasons: ['stub uncertified'],
            durationMs: 0,
          }),
        });
        await driver.probe({ env: h.env, userHomeDir: path.join(h.tmp, 'home'), cwd: h.tmp });
        const handle = driver.startTurn({
          runId: h.runId('run_pi_warm'),
          sessionId: 'sess_pi_warm',
          prompt: 'hello',
          sandboxDir: h.sandboxDir,
          cwd: h.tmp,
          env: h.env,
          timeoutMs: 10_000,
        });
        void handle.abort();
        const result = await handle.result;
        assert.equal(result.status, 'aborted');
        assert.equal(
          h.supervisor.specs.length,
          1,
          'warm cache + free lock issues spawn in the same tick',
        );
      } finally {
        await h.cleanup();
      }
    },
  );
});
