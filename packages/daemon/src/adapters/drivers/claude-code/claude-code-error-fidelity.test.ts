/**
 * M5 error-fidelity regression for ClaudeCodeDriver (startup-failure masking).
 *
 * Same contract as the Pi driver: when the managed CLI FAILED TO START (non-zero exit / fatal
 * signal with no session header, no assistant output and no `result` frame), the driver reports
 * the REAL process outcome plus the real stderr tail — e.g. a systemd spawn refusal
 * ("Unit ... was already loaded or has a fragment file") — instead of a protocol symptom
 * ("... without a result frame"). A structured `result` frame always wins over that wording.
 *
 * Cases:
 * (a) spawn refusal (no output) → real stderr + exit code;
 * (b) mid-turn failures (rate-limit / crash / exit-0 error) → their EXACT clean diagnostics,
 *     with no "Claude Code exited with code N:" prefix;
 * (c) exit 0 with a successful result frame but an unusable session id → the genuine
 *     "completed without reporting a valid session id" message;
 * (d) partial/garbage stdout + exit 1 + NO session header → real stderr surfaced.
 *
 * Every subprocess here is a test-owned wrapper script (never a real CLI).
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
import { ClaudeCodeDriver } from './claude-code-driver.js';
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

const SYSTEMD_REFUSAL =
  'Failed to start transient service unit: Unit agent-delegate-refused.service was already loaded or has a fragment file.';
const NO_SESSION_ID_MESSAGE = 'Claude Code completed without reporting a valid session id.';

function baseRequest(h: Harness, overrides: Partial<DriverTurnRequest> = {}): DriverTurnRequest {
  return {
    runId: h.runId('run_claude_fidelity'),
    sessionId: 'sess_claude_fidelity',
    prompt: 'do the thing',
    cwd: h.repoDir,
    env: h.env,
    ...overrides,
  };
}

function makeDriver(h: Harness): ClaudeCodeDriver {
  return new ClaudeCodeDriver({
    supervisor: h.supervisor,
    broker: h.broker,
    env: h.env,
    mounter: h.mounter,
  });
}

/**
 * Wrapper-script binary: emits the given stdout lines, writes the systemd refusal to stderr, then
 * exits with `exitCode`. Used through `binaryPath`, so the fake-bin env is bypassed deterministically.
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

/**
 * Wrapper-script binary that consumes stdin (like a real `-p` CLI) and then emits one successful
 * `result` frame carrying an UNSAFE session id, exiting 0.
 */
function writeUnsafeSessionWrapper(h: Harness, name: string): string {
  const bin = path.join(h.tmp, name);
  const resultFrame = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 5,
    num_turns: 1,
    result: 'looks successful but has no usable session id',
    session_id: '-bad',
    total_cost_usd: 0.0001,
    usage: { input_tokens: 3, output_tokens: 1 },
  });
  fs.writeFileSync(
    bin,
    [
      '#!/usr/bin/env node',
      'let sent = false;',
      'const emit = () => {',
      '  if (sent) return;',
      '  sent = true;',
      `  process.stdout.write(${JSON.stringify(`${resultFrame}\n`)});`,
      '};',
      'process.stdin.resume();',
      "process.stdin.on('data', () => setTimeout(emit, 10));",
      "process.stdin.on('end', emit);",
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return bin;
}

describe('M5 ClaudeCodeDriver error fidelity (startup failure must surface the real cause)', () => {
  it(
    '(a) systemd spawn refusal (exit 1, zero output) → real stderr + exit code, not a protocol symptom',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-fidelity-a-');
      try {
        const bin = writeRefusalWrapper(h, 'claude-refused', [], 1);
        const handle = makeDriver(h).startTurn(baseRequest(h, { binaryPath: bin }));
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, 1);
        assert.equal(result.errorMessage, `Claude Code exited with code 1: ${SYSTEMD_REFUSAL}`);
        assert.ok(result.errorMessage!.includes('was already loaded or has a fragment file'));
        assert.ok(!result.errorMessage!.includes('without a result frame'), 'no protocol symptom');
        assert.ok(!result.errorMessage!.includes(NO_SESSION_ID_MESSAGE));
        assert.equal((events.at(-1) as TurnFailed).message, result.errorMessage);
        assert.deepEqual(types(events), ['turn_started', 'turn_failed']);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    '(b1) mid-turn rate-limit → EXACT clean diagnostic (no startup-failure prefix)',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-fidelity-b1-');
      try {
        const handle = makeDriver(h).startTurn(
          baseRequest(h, { prompt: '[scenario:rate-limit] go' }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'rate_limited');
        assert.equal(result.exitCode, 1);
        assert.equal(
          result.errorMessage,
          '429 Too Many Requests: rate_limit_error - usage limit exceeded, retry after 60s',
        );
        assert.ok(!result.errorMessage!.startsWith('Claude Code exited with code'));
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
      const h = await createHarness('ad-m5-claude-fidelity-b2-');
      try {
        const handle = makeDriver(h).startTurn(baseRequest(h, { prompt: '[scenario:crash] boom' }));
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, 1);
        assert.equal(result.errorMessage, '[fake-claude] fatal: simulated mid-turn process crash');
        assert.ok(!result.errorMessage!.startsWith('Claude Code exited with code'));
      } finally {
        await h.cleanup();
      }
    },
  );

  it('(b3) exit-0 execution error → EXACT structured diagnostic', T, async () => {
    const h = await createHarness('ad-m5-claude-fidelity-b3-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, { prompt: '[scenario:exit0-error] fail' }),
      );
      const result = await handle.result;
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'error');
      assert.equal(result.exitCode, 0);
      assert.equal(result.errorMessage, 'Simulated Claude exit-0 execution failure');
    } finally {
      await h.cleanup();
    }
  });

  it(
    '(c) exit 0, successful result frame, unusable session id → genuine missing-session-id message',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-fidelity-c-');
      try {
        const bin = writeUnsafeSessionWrapper(h, 'claude-unsafe-session');
        const handle = makeDriver(h).startTurn(baseRequest(h, { binaryPath: bin }));
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, 0);
        assert.equal(result.nativeSessionId, null);
        assert.equal(result.errorMessage, NO_SESSION_ID_MESSAGE);
        assert.equal((events.at(-1) as TurnFailed).message, NO_SESSION_ID_MESSAGE);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    '(d) garbage stdout + exit 1 + NO session header → real stderr surfaced (fact-based gate)',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-fidelity-d-');
      try {
        const bin = writeRefusalWrapper(
          h,
          'claude-refused-garbage',
          ['stray non-JSON diagnostic banner', '{"type":"unknown_frame"}'],
          1,
        );
        const handle = makeDriver(h).startTurn(baseRequest(h, { binaryPath: bin }));
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.exitCode, 1);
        assert.equal(result.nativeSessionId, null);
        assert.equal(result.errorMessage, `Claude Code exited with code 1: ${SYSTEMD_REFUSAL}`);
        assert.ok(!result.errorMessage!.includes('without a result frame'));
        assert.deepEqual(types(events), ['turn_started', 'turn_failed']);
      } finally {
        await h.cleanup();
      }
    },
  );
});
