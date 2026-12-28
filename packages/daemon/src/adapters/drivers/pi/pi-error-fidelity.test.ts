/**
 * M5 error-fidelity regression (BLOCKER: startup-failure masking).
 *
 * When the managed CLI FAILED TO START (non-zero exit / fatal signal with no session header,
 * no assistant output and no terminal frame), the driver must surface the REAL process outcome
 * plus the real stderr tail — e.g. a systemd spawn refusal ("Unit ... was already loaded or has
 * a fragment file") — and never the downstream protocol symptom ("Pi session file did not yield
 * a session id"). Reproduced with a wrapper-script binary (never the real CLI): the wrapper
 * exits non-zero writing the distinctive refusal to stderr.
 *
 * The gate must be FACT-BASED, not exit-code-alone:
 * (a) spawn refusal (no output) → real stderr;
 * (b) ordinary mid-turn failure (structured stopReason/errorMessage, exit 1) → exact clean
 *     CLI diagnostic preserved, no "Pi exited with code" prefix;
 * (c) exit 0 with agent_end but an unsafe/missing session id → the genuine F19 message;
 * (d) partial/garbage stdout + exit 1 + NO session header → real stderr surfaced (proves the
 *     gate is "no usable facts", not "any output at all").
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { DriverTurnRequest } from '../core/index.js';
import {
  collect,
  TEST_TIMEOUT_MS,
  types,
  type TurnFailed,
  createDriverHarnessWith,
  type HarnessOptions,
} from '@agent-delegate/test-kit';
import { PiDriver } from './pi-driver.js';
import { PI_MISSING_SESSION_ID_MESSAGE } from './pi-stream-parser.js';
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

const T = { timeout: TEST_TIMEOUT_MS };
type Harness = Awaited<ReturnType<typeof createHarness>>;

/** The distinctive systemd transient-unit spawn-refusal stderr (never produced by a fake CLI). */
const SYSTEMD_REFUSAL =
  'Failed to start transient service unit: Unit agent-delegate-refused.service was already loaded or has a fragment file.';

function baseRequest(h: Harness, overrides: Partial<DriverTurnRequest> = {}): DriverTurnRequest {
  return {
    runId: h.runId('run_pi_fidelity'),
    sessionId: 'sess_pi_fidelity',
    prompt: 'do the thing',
    cwd: h.repoDir,
    sandboxDir: h.sandboxDir,
    env: h.env,
    ...overrides,
  };
}

function makeDriver(h: Harness): PiDriver {
  return new PiDriver({
    supervisor: h.supervisor,
    broker: h.broker,
    env: h.env,
    mounter: h.mounter,
  });
}

/**
 * Wrapper-script binary standing in for a CLI that systemd refuses to start: writes the
 * refusal to stderr, optionally emits stdout lines first, then exits with `exitCode`.
 * `binaryPath` overrides the fake-bin env, so nothing here ever invokes a real CLI.
 */
function writeRefusalWrapper(
  h: Harness,
  name: string,
  stdoutLines: readonly string[],
  exitCode: number,
): string {
  const bin = path.join(h.tmp, name);
  const emit = stdoutLines
    .map((line) => `process.stdout.write(${JSON.stringify(`${line}\n`)});`)
    .join('\n');
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node\n${emit}\nprocess.stderr.write(${JSON.stringify(`${SYSTEMD_REFUSAL}\n`)});\nprocess.exit(${exitCode});\n`,
    { mode: 0o755 },
  );
  return bin;
}

describe('M5 PiDriver error fidelity (startup failure must surface the real cause)', () => {
  it(
    '(a) systemd spawn refusal (exit 1, zero output) → real stderr in message, NOT the session-id symptom',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-fidelity-a-');
      try {
        const bin = writeRefusalWrapper(h, 'pi-refused', [], 1);
        const handle = makeDriver(h).startTurn(baseRequest(h, { binaryPath: bin }));
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.exitCode, 1);
        assert.equal(result.errorMessage, `Pi exited with code 1: ${SYSTEMD_REFUSAL}`);
        assert.ok(
          !result.errorMessage!.includes(PI_MISSING_SESSION_ID_MESSAGE),
          'the symptom must not mask the cause',
        );
        assert.ok(result.errorMessage!.includes('was already loaded or has a fragment file'));
        const terminal = events.at(-1) as TurnFailed;
        assert.equal(terminal.type, 'turn_failed');
        assert.equal(terminal.message, result.errorMessage);
        assert.deepEqual(types(events), ['turn_started', 'turn_failed']);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    '(b) mid-turn rate-limit (exit 1 WITH structured agent_end) keeps the EXACT clean diagnostic',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-fidelity-b-');
      try {
        const handle = makeDriver(h).startTurn(
          baseRequest(h, { prompt: '[scenario:rate-limit] go' }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'rate_limited');
        assert.equal(result.exitCode, 1);
        assert.equal(result.errorMessage, '429 Too Many Requests: rate limit exceeded');
        assert.ok(
          !result.errorMessage!.startsWith('Pi exited with code'),
          'no startup-failure prefix on a mid-turn diagnostic',
        );
        assert.equal((events.at(-1) as TurnFailed).reason, 'rate_limited');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    '(b2) mid-turn crash → EXACT stderr-tail diagnostic (no startup-failure prefix)',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-fidelity-b2-');
      try {
        const handle = makeDriver(h).startTurn(baseRequest(h, { prompt: '[scenario:crash] boom' }));
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, 1);
        assert.equal(result.errorMessage, '[fake-pi] fatal: simulated mid-turn process crash');
        assert.ok(!result.errorMessage!.startsWith('Pi exited with code'));
      } finally {
        await h.cleanup();
      }
    },
  );

  it('(b3) exit-0 assistant error → EXACT structured diagnostic', T, async () => {
    const h = await createHarness('ad-m5-pi-fidelity-b3-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, { prompt: '[scenario:exit0-error] fail' }),
      );
      const result = await handle.result;
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'error');
      assert.equal(result.exitCode, 0);
      assert.equal(result.errorMessage, 'Simulated Pi exit-0 assistant error');
    } finally {
      await h.cleanup();
    }
  });

  it(
    '(c) exit 0 with agent_end but unsafe session header → genuine F19 missing-session-id message',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-fidelity-c-');
      try {
        const sessionPath = path.join(h.sandboxDir, 'pi-agent', 'session.jsonl');
        fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
        fs.writeFileSync(
          sessionPath,
          `${JSON.stringify({ type: 'session', version: 3, id: '-bad', timestamp: 't', cwd: h.repoDir })}\n`,
          'utf8',
        );
        const handle = makeDriver(h).startTurn(
          baseRequest(h, { prompt: '[scenario:happy-chat] x' }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.exitCode, 0);
        assert.equal(result.nativeSessionId, null);
        assert.equal(result.errorMessage, PI_MISSING_SESSION_ID_MESSAGE);
        assert.equal((events.at(-1) as TurnFailed).message, PI_MISSING_SESSION_ID_MESSAGE);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    '(d) garbage stdout + exit 1 + NO session header → real stderr surfaced (fact-based gate, not "any output")',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-fidelity-d-');
      try {
        const bin = writeRefusalWrapper(
          h,
          'pi-refused-garbage',
          ['stray non-JSON diagnostic banner', '{"type":"agent_start"}', '{"type":"turn_start"}'],
          1,
        );
        const handle = makeDriver(h).startTurn(baseRequest(h, { binaryPath: bin }));
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.exitCode, 1);
        assert.equal(result.nativeSessionId, null);
        assert.equal(result.errorMessage, `Pi exited with code 1: ${SYSTEMD_REFUSAL}`);
        assert.ok(!result.errorMessage!.includes(PI_MISSING_SESSION_ID_MESSAGE));
        assert.deepEqual(types(events), ['turn_started', 'turn_failed']);
      } finally {
        await h.cleanup();
      }
    },
  );
});
