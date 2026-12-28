import assert from 'node:assert/strict';
import fs from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { StateRootSecurityError } from '../../config/index.js';
import { SandboxError } from '../../adapters/git-overlay/types.js';
import type { DaemonRequestContext, DaemonRouteDefinition, ReadJsonBodyOptions } from './types.js';
import { createLoopbackSecurityPolicy } from '../../security/headers.js';
import { HttpRequestError } from './http-utils.js';
import { createRunsRoutes, type RunsRouteDeps } from './runs-routes.js';
import { api, cleanupDir, makeIsolatedEnv, type IsolatedEnv } from '@agent-delegate/test-kit';
import {
  startDaemonRuntime,
  type RunningDaemonHandle,
} from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

/**
 * M6 error-provenance regressions (Tier-5 challenger_2).
 *
 * `mountSession` throws the SAME `StateRootSecurityError` codes for two different subsystems:
 * client-supplied `skillPaths` (`sandbox/skill-mounter.ts`) and the server-owned layout
 * (`sandbox/auth-symlinks.ts` for `~/.codex`, state-root setup). The code carries no provenance,
 * so `server/m5-routes.ts` decides the HTTP status from the REQUEST's `skillPaths` (the only data
 * the client controls): 400 INVALID_BODY iff the error names one of them, otherwise 500.
 */

interface ApiErrorBody {
  status: number;
  code?: string;
  message?: string;
}

// ---------------------------------------------------------------------------
// Handler-level harness: drives the real `POST /api/driver-runs` route handler with a
// `runs` stub that throws a chosen error, so the mapper's decision is observed directly
// (what the route throws) in addition to the HTTP status asserted end-to-end below.
// ---------------------------------------------------------------------------

function findRoute(
  routes: readonly DaemonRouteDefinition[],
  method: string,
  p: string,
): DaemonRouteDefinition {
  const route = routes.find(
    (r) => r.path === p && (r.method === method || r.method.includes(method as never)),
  );
  assert.ok(route, `route ${method} ${p} must exist`);
  return route;
}

/** Every unused dependency member throws so an unexpected call by the create route fails loudly. */
function unusedMember(name: string): never {
  throw new Error(`${name} must not be called by POST /api/driver-runs in this harness`);
}

const unusedDoctor: RunsRouteDeps['doctor'] = {
  getCachedReport: () => unusedMember('doctor.getCachedReport'),
  getOrScan: () => unusedMember('doctor.getOrScan'),
  scan: () => unusedMember('doctor.scan'),
};

const unusedMcpServer: RunsRouteDeps['mcpServer'] = {
  handleNodeRequest: () => unusedMember('mcpServer.handleNodeRequest'),
};

/**
 * Real `DaemonRequestContext` built from unbound `node:http` objects (no socket is ever connected and
 * no port is bound). The create handler only touches `readJsonBody`/`sendJson`; `req`/`res` are read
 * exclusively by `/mcp`, which this harness never invokes.
 */
function buildRequestContext(
  body: unknown,
  onSendJson: (statusCode: number) => void,
): DaemonRequestContext {
  const req = new IncomingMessage(new net.Socket());
  req.method = 'POST';
  req.url = '/api/driver-runs';
  const res = new ServerResponse(req);
  return {
    req,
    res,
    method: 'POST',
    pathname: '/api/driver-runs',
    searchParams: new URLSearchParams(),
    params: {},
    securityPolicy: createLoopbackSecurityPolicy({
      boundPort: 1,
      daemonToken: 'm6-provenance-harness-token',
    }),
    readJsonBody: async <T = unknown>(_options?: ReadJsonBodyOptions) => body as T,
    sendJson: (statusCode: number) => {
      onSendJson(statusCode);
    },
    sendError: () => {
      assert.fail('route must not call sendError directly');
    },
  };
}

async function invokeCreateRoute(
  createError: unknown,
  body: unknown,
): Promise<{ thrown: unknown; sentStatus: number | null }> {
  const runs: RunsRouteDeps['runs'] = {
    create: async () => {
      throw createError;
    },
    abort: () => unusedMember('runs.abort'),
    get: () => unusedMember('runs.get'),
    listPermissions: () => unusedMember('runs.listPermissions'),
    resolvePermission: () => unusedMember('runs.resolvePermission'),
  };
  const route = findRoute(
    createRunsRoutes({ doctor: unusedDoctor, runs, mcpServer: unusedMcpServer }),
    'POST',
    '/api/driver-runs',
  );
  let thrown: unknown = null;
  let sentStatus: number | null = null;
  const ctx = buildRequestContext(body, (statusCode) => {
    sentStatus = statusCode;
  });
  try {
    await route.handler(ctx);
  } catch (err) {
    thrown = err;
  }
  return { thrown, sentStatus };
}

function assertIsInvalidBody(thrown: unknown, skillPath: string): void {
  assert.ok(thrown instanceof HttpRequestError, `expected HttpRequestError, got ${String(thrown)}`);
  assert.equal(thrown.statusCode, 400);
  assert.equal(thrown.code, 'INVALID_BODY');
  assert.ok(
    thrown.message.includes(skillPath),
    `message must name ${skillPath}: ${thrown.message}`,
  );
}

// ---------------------------------------------------------------------------
// End-to-end through the real daemon (isolated HOME/TMPDIR, fake CLIs).
// ---------------------------------------------------------------------------

describe(
  'M6 error provenance: client skill-path faults are 400, server-owned faults are 500',
  { timeout: 120_000 },
  () => {
    it('(A1) skillPaths entry whose parent is a regular file → raw ENOTDIR → 400 INVALID_BODY naming the path', async () => {
      const iso = makeIsolatedEnv('ad-m6w4-enotdir-');
      const handle = await startM5Daemon(iso);
      try {
        // A regular file where a directory component is expected: lstatSync(<file>/<x>) → ENOTDIR.
        const notADir = path.join(iso.tmp, 'parent-is-a-file');
        fs.writeFileSync(notADir, 'regular file', { mode: 0o600 });
        const skillPath = path.join(notADir, 'skill-a');
        const res = await api<ApiErrorBody>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-chat] enotdir skill',
          skillPaths: [skillPath],
          cwd: iso.tmp,
        });
        assert.equal(
          res.status,
          400,
          `raw ENOTDIR for a client skillPath must be 400, got ${res.status}: ${JSON.stringify(res.body)}`,
        );
        assert.equal(res.body.code, 'INVALID_BODY');
        assert.ok(
          (res.body.message ?? '').includes(skillPath),
          `400 message must name the offending skillPath ${skillPath}: ${res.body.message}`,
        );
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('(A2) ENAMETOOLONG skillPaths entry (component > 255 bytes) → 400 INVALID_BODY naming the path', async () => {
      const iso = makeIsolatedEnv('ad-m6w4-enametoolong-');
      const handle = await startM5Daemon(iso);
      try {
        const skillPath = path.join(iso.tmp, 'x'.repeat(300));
        const res = await api<ApiErrorBody>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-chat] nametoolong skill',
          skillPaths: [skillPath],
          cwd: iso.tmp,
        });
        assert.equal(
          res.status,
          400,
          `ENAMETOOLONG for a client skillPath must be 400, got ${res.status}: ${JSON.stringify(res.body)}`,
        );
        assert.equal(res.body.code, 'INVALID_BODY');
        assert.ok(
          (res.body.message ?? '').includes(skillPath),
          `400 message must name the offending skillPath ${skillPath}: ${res.body.message}`,
        );
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('canonical comparison: `..`-segment and trailing-slash spellings of a failing relative skillPath still classify as client input (400)', async () => {
      const iso = makeIsolatedEnv('ad-m6w4-canonical-');
      const handle = await startM5Daemon(iso);
      try {
        // Relative skill paths are resolved by the mounter against the daemon's process.cwd()
        // (skill-mounter.ts `path.resolve(rawPath)`); the in-process daemon runs in THIS process.
        const missingName = 'ad-m6w4-canonical-missing-skill';
        assert.equal(
          fs.existsSync(path.join(process.cwd(), missingName)),
          false,
          'precondition: skill path must not exist',
        );

        const spellings = [
          path.join('.', missingName, '..', missingName),
          `${path.join('.', missingName)}${path.sep}`,
        ];
        for (const spelling of spellings) {
          const res = await api<ApiErrorBody>(handle, 'POST', '/api/driver-runs', {
            adapterId: 'claude-code',
            prompt: '[scenario:happy-chat] canonical spelling',
            skillPaths: [spelling],
            cwd: iso.tmp,
          });
          assert.equal(
            res.status,
            400,
            `canonical spelling ${spelling} must be a client 400, got ${res.status}: ${JSON.stringify(res.body)}`,
          );
          assert.equal(res.body.code, 'INVALID_BODY');
          assert.ok(
            (res.body.message ?? '').includes(missingName),
            `400 message must name the skill path for spelling ${spelling}: ${res.body.message}`,
          );
        }
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('(B) isolated HOME with ~/.codex as a symlink to a real dir, codex run with NO skillPaths → 500 INTERNAL_ERROR (not 400); daemon stays healthy', async () => {
      const iso = makeIsolatedEnv('ad-m6w4-codex-home-');
      const handle = await startM5Daemon(iso);
      try {
        // Server-owned layout fault: the auth-symlink mounter refuses to traverse a symlinked
        // `~/.codex` (auth-symlinks.ts SYMLINK_REJECTED, targetPath=<home>/.codex). No skillPaths.
        const realCodexHome = path.join(iso.tmp, 'real-codex-home');
        fs.mkdirSync(realCodexHome, { recursive: true, mode: 0o700 });
        fs.symlinkSync(
          realCodexHome,
          path.join(iso.home, '.codex'),
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        fs.writeFileSync(path.join(realCodexHome, 'auth.json'), '{"key":"k"}', { mode: 0o600 });

        // NOTE: the 500 body intentionally hides the real cause (`daemon-server.ts` "Never leak
        // stack traces, internal error details, or secrets in 500 responses") — do not "fix" that.
        // The real message is proven preserved at the route layer by (B-handler) below. (Since Wave 2 / L3
        // the daemon writes ONE secret-redacted stderr line for unhandled route errors — see
        // `w2-internal-error-logging.test.ts`; the HTTP body is still the generic payload.)
        const capturedStderr: string[] = [];
        const origWrite = process.stderr.write;
        process.stderr.write = ((chunk: string | Uint8Array): boolean => {
          capturedStderr.push(
            typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
          );
          return true;
        }) as typeof process.stderr.write;
        let res: { status: number; body: ApiErrorBody };
        try {
          res = await api<ApiErrorBody>(handle, 'POST', '/api/driver-runs', {
            adapterId: 'codex',
            prompt: '[scenario:happy-chat] symlinked codex home',
          });
        } finally {
          process.stderr.write = origWrite;
        }
        assert.match(capturedStderr.join(''), /SYMLINK_REJECTED/);

        assert.equal(
          res.status,
          500,
          `symlinked ~/.codex is a server condition: must stay 500, not 400, got ${res.status}: ${JSON.stringify(res.body)}`,
        );
        assert.equal(res.body.code, 'INTERNAL_ERROR');

        const health = await api<{ ok: boolean }>(handle, 'GET', '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.ok, true);
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('(C) negative control: genuine internal fault (SANDBOX_CORRUPTED) → 500, not masked as 400', async () => {
      const iso = makeIsolatedEnv('ad-m6w4-corrupt-');
      const handle = await startM5Daemon(iso);
      try {
        const sessionId = 'sess-m6w4-corrupt';
        const skillsMirrorDir = path.join(iso.tmp, 'state', 'sessions', sessionId, 'skills');
        fs.mkdirSync(skillsMirrorDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(skillsMirrorDir, 'stale-regular-file'), 'not a symlink', {
          mode: 0o600,
        });
        // A skillPath that exists and is valid would otherwise be accepted; the corruption is server-side.
        const skillPath = path.join(iso.tmp, 'ok-skill');
        fs.mkdirSync(skillPath, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(skillPath, 'SKILL.md'), '# ok', { mode: 0o600 });

        const capturedStderr: string[] = [];
        const origWrite = process.stderr.write;
        process.stderr.write = ((chunk: string | Uint8Array): boolean => {
          capturedStderr.push(
            typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
          );
          return true;
        }) as typeof process.stderr.write;
        let res: { status: number; body: ApiErrorBody };
        try {
          res = await api<ApiErrorBody>(handle, 'POST', '/api/driver-runs', {
            adapterId: 'claude-code',
            sessionId,
            prompt: '[scenario:happy-chat] corrupt sandbox',
            skillPaths: [skillPath],
          });
        } finally {
          process.stderr.write = origWrite;
        }
        assert.match(capturedStderr.join(''), /SANDBOX_CORRUPTED/);
        assert.equal(
          res.status,
          500,
          `SANDBOX_CORRUPTED must stay 500 even when skillPaths are present, got ${res.status}: ${JSON.stringify(res.body)}`,
        );
        assert.equal(res.body.code, 'INTERNAL_ERROR');

        const health = await api<{ ok: boolean }>(handle, 'GET', '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.ok, true);
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('(D) SYMLINK_REJECTED with targetPath NOT among skillPaths → rethrown unchanged (500); a matching targetPath → 400', async () => {
      const skill = path.join(os.tmpdir(), 'ad-m6w4-harness-skill');
      const codexHome = path.join(os.tmpdir(), 'ad-m6w4-harness-home', '.codex');

      const serverOwned = new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing to traverse symlinked auth parent directory: ${codexHome}`,
        { targetPath: codexHome },
      );
      const serverOwnedRes = await invokeCreateRoute(serverOwned, {
        adapterId: 'codex',
        prompt: 'x',
        skillPaths: [skill],
      });
      assert.equal(
        serverOwnedRes.thrown,
        serverOwned,
        'SYMLINK_REJECTED whose targetPath is not a request skillPath must be rethrown unchanged',
      );
      assert.equal(serverOwnedRes.sentStatus, null);

      const clientOwned = new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Skill directory must not be a symlink: ${skill}`,
        { targetPath: skill },
      );
      const clientOwnedRes = await invokeCreateRoute(clientOwned, {
        adapterId: 'claude-code',
        prompt: 'x',
        skillPaths: [skill],
      });
      assertIsInvalidBody(clientOwnedRes.thrown, skill);
      assert.equal(clientOwnedRes.sentStatus, null);
    });

    it('(D2) typed SANDBOX_CORRUPTED and a pathless raw ENOTDIR are rethrown; raw EIO outside skillPaths is rethrown; EACCES on a skillPath stays unmapped', async () => {
      const skill = path.join(os.tmpdir(), 'ad-m6w4-harness-skill');
      const outside = path.join(os.tmpdir(), 'ad-m6w4-harness-outside');
      const body = { adapterId: 'claude-code', prompt: 'x', skillPaths: [skill] };

      const corrupted = new SandboxError(
        'SANDBOX_CORRUPTED',
        'Refusing to overwrite non-symlink entry at skill mount target: /x',
        { targetPath: '/x' },
      );
      const corruptedRes = await invokeCreateRoute(corrupted, body);
      assert.equal(
        corruptedRes.thrown,
        corrupted,
        'SANDBOX_CORRUPTED must never be a client error',
      );
      assert.equal(corruptedRes.sentStatus, null);

      const eio = Object.assign(new Error('EIO: i/o error, lstat'), {
        code: 'EIO',
        errno: -5,
        syscall: 'lstat',
        path: outside,
      });
      const eioRes = await invokeCreateRoute(eio, body);
      assert.equal(
        eioRes.thrown,
        eio,
        'raw EIO naming a non-skill path must be rethrown unchanged',
      );
      assert.equal(eioRes.sentStatus, null);

      const pathless = Object.assign(new Error('ENOTDIR: not a directory, lstat'), {
        code: 'ENOTDIR',
        errno: -20,
        syscall: 'lstat',
      });
      const pathlessRes = await invokeCreateRoute(pathless, body);
      assert.equal(
        pathlessRes.thrown,
        pathless,
        'a pathless raw ENOTDIR must NOT be a client error',
      );
      assert.equal(pathlessRes.sentStatus, null);

      const eacces = Object.assign(new Error('EACCES: permission denied, lstat'), {
        code: 'EACCES',
        errno: -13,
        syscall: 'lstat',
        path: skill,
      });
      const eaccesRes = await invokeCreateRoute(eacces, body);
      assert.equal(
        eaccesRes.thrown,
        eacces,
        'EACCES must stay unmapped even when it names a request skillPath',
      );
      assert.equal(eaccesRes.sentStatus, null);
    });

    it('(B-handler) auth-symlink SYMLINK_REJECTED (<home>/.codex) is rethrown unchanged by the create route — the real server-side message survives at the route layer', async () => {
      const home = path.join(os.tmpdir(), 'ad-m6w4-harness-home');
      const codexHome = path.join(home, '.codex');
      const err = new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing to traverse symlinked auth parent directory: ${codexHome}`,
        { targetPath: codexHome },
      );
      // No skillPaths (as in the (B) e2e case): provenance can never be established.
      const noSkills = await invokeCreateRoute(err, { adapterId: 'codex', prompt: 'x' });
      assert.equal(
        noSkills.thrown,
        err,
        'the real StateRootSecurityError must be rethrown, not rewritten to a 400',
      );
      assert.ok(err instanceof StateRootSecurityError && err.message.includes(codexHome));
      assert.equal(noSkills.sentStatus, null);

      // With an unrelated skillPath present: still server-owned.
      const otherSkill = path.join(home, 'some-skill');
      const withOtherSkill = await invokeCreateRoute(err, {
        adapterId: 'codex',
        prompt: 'x',
        skillPaths: [otherSkill],
      });
      assert.equal(withOtherSkill.thrown, err);
      assert.equal(withOtherSkill.sentStatus, null);
    });

    it('canonical comparison at the route layer: SKILL.md spelling, `..` segments and trailing slash all match the rejected skill dir', async () => {
      const base = path.join(os.tmpdir(), 'ad-m6w4-harness-canonical');
      const skillDir = path.join(base, 'skills', 'foo');
      const rejected = new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Skill path is not a directory: ${skillDir}`,
        { targetPath: skillDir },
      );

      for (const spelling of [
        path.join(base, 'skills', 'foo', 'SKILL.md'),
        path.join(base, 'skills', '..', 'skills', 'foo'),
        `${skillDir}${path.sep}`,
        skillDir,
      ]) {
        const res = await invokeCreateRoute(rejected, {
          adapterId: 'claude-code',
          prompt: 'x',
          skillPaths: [spelling],
        });
        assertIsInvalidBody(res.thrown, skillDir);
      }

      // A different directory under the same parent is NOT the rejected path.
      const sibling = await invokeCreateRoute(rejected, {
        adapterId: 'claude-code',
        prompt: 'x',
        skillPaths: [path.join(base, 'skills', 'bar')],
      });
      assert.equal(
        sibling.thrown,
        rejected,
        'a sibling skill path must not lend provenance to another path',
      );
    });
  },
);
