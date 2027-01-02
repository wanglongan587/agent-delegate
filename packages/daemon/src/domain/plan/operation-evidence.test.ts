import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import { confirmedOperation, operationEvidence, testCommand } from './operation-evidence.js';

const base = {
  toolCallId: 't',
  runId: 'r',
  sessionId: 's',
  timestamp: '2026-12-01T00:00:00.000Z',
  rawPointer: { filePath: 'log', byteOffset: 0, byteLength: 1 },
  category: 'bash',
} as const;
const start = {
  ...base,
  type: 'tool_call_started',
  toolName: 'shell',
  input: { command: 'pnpm test' },
} as const;
const finish = {
  ...base,
  type: 'tool_call_finished',
  output: { exitCode: 0 },
  isError: false,
} as const;
const remote = { ...start, input: { command: 'gh pr create' } };
const receipt = { success: true, receiptId: 'receipt' };

function checked(...events: CanonicalAgentEvent[]) {
  return operationEvidence(events).verification;
}

it('recognizes complete single test commands and rejects compound or unrelated commands', () => {
  for (const command of [
    ' node --test ./test.mjs ',
    'pnpm test',
    'npm run test',
    'bun test',
    'deno test',
    'yarn test',
    'cargo test',
    'go test ./...',
    'pytest',
    'vitest run',
    'pytest -q -s',
    'cargo test --workspace',
    'cargo test -p package',
    'npm test -- --run --coverage',
    'node --test --test-concurrency=12',
    'pnpm test --quiet',
    'PNPM  run test --filter @scope/a:test --runInBand',
  ]) {
    assert.equal(testCommand(command), true, command);
  }
  for (const command of [
    '',
    'pnpm install',
    'pnpmtest',
    'test',
    'echo pnpm test',
    'pnpm tests',
    'pnpm test ; true',
    'pnpm test || echo ok',
    'pnpm test | cat',
    'pnpm test\ntrue',
    'pnpm test $(echo ok)',
    'node --test&&true',
    'node --test --help',
    'node --test --version',
    'node --test -h',
    'node --test -v',
    'node --test --list',
    'node --test --watch',
    'node --test --test-only',
    'npm test --if-present',
    'pnpm test -- --help',
    'pnpm test --listTests',
    'pnpm test --passWithNoTests',
    'pnpm test --dry-run',
    'pnpm test --dryRun=true',
    'pytest --collect-only',
    'pytest --co',
    'pytest -V',
    'cargo test --no-run',
    'cargo test -- --list',
    'go test -list ./...',
    'vitest list',
    'vitest version',
    'vitest help',
    'vitest --mode=list',
    'vitest --filter',
    'vitest --filter --help',
    'node --test --test-concurrency=0',
    'vitest watch',
    'vitest dev',
    'vitest bench',
    'vitest init',
  ]) {
    assert.equal(testCommand(command), false, command);
  }
});

it('requires a structured terminal exit code and keeps ambiguous results unresolved', () => {
  assert.equal(checked(), 'unknown');
  assert.equal(checked(start), 'pending');
  assert.equal(checked(finish), 'unknown');
  assert.equal(checked(start, finish), 'passed');
  assert.equal(checked({ ...start, input: { command: 'node --test --help' } }, finish), 'unknown');
  assert.equal(checked(start, { ...finish, isError: true }), 'failed');
  for (const output of [
    { exit_code: 0 },
    ...['completed', 'success', 'succeeded', 'passed'].map((status) => ({ status, exitCode: 0 })),
  ]) {
    assert.equal(checked(start, { ...finish, output }), 'passed');
  }
  for (const output of [
    null,
    [],
    undefined,
    false,
    {},
    { success: true },
    { exit_code: '0' },
    { exitCode: 0, exit_code: '1' },
    { exitCode: 1.1 },
    { status: 'running', exitCode: 0 },
    '1 passed',
  ]) {
    const result = operationEvidence([start, { ...finish, output }]);
    assert.equal(result.verification, 'unknown');
    assert.deepEqual(result.unresolvedCalls, ['t']);
  }
  for (const output of [
    { exitCode: 1 },
    { exit_code: -1 },
    { exitCode: 0, exit_code: 1 },
    { exitCode: 0, error: 'failure' },
    { failed: true },
    { success: false },
    { isError: true },
    ...['failed', 'error', 'aborted', 'cancelled', 'timed_out'].map((status) => ({
      status,
      exitCode: 0,
    })),
  ]) {
    const result = operationEvidence([start, { ...finish, output }]);
    assert.equal(result.verification, 'failed');
    assert.deepEqual(result.unresolvedCalls, []);
  }
});

it('invalidates verification on subsequent edits, incomplete tests or unexpected shell input', () => {
  assert.equal(checked(start, finish, { ...start, toolCallId: 't2' }), 'pending');
  assert.equal(
    checked(
      start,
      finish,
      { ...start, toolCallId: 't2' },
      { ...finish, toolCallId: 't2', output: {} },
    ),
    'unknown',
  );
  assert.equal(
    checked(
      start,
      { ...finish, isError: true },
      { ...start, toolCallId: 't2' },
      { ...finish, toolCallId: 't2' },
    ),
    'failed',
  );
  for (const event of [
    { ...start, category: 'edit' },
    { ...finish, category: 'edit' },
    remote,
  ] as const) {
    assert.equal(checked(start, finish, event), 'unknown');
  }
  assert.equal(operationEvidence([{ ...start, category: 'edit' }]).edited, true);
  assert.equal(
    checked(start, { ...base, type: 'tool_call_updated', outputDelta: 'abc' }, finish),
    'passed',
  );
  assert.equal(
    checked(start, { ...base, type: 'tool_call_updated', inputTruncated: true }, finish),
    'unknown',
  );
  assert.equal(
    checked(start, { ...base, type: 'tool_call_updated', input: start.input }, finish),
    'passed',
  );
  assert.equal(checked({ ...start, inputTruncated: true }, finish), 'unknown');
  assert.equal(checked({ ...start, category: 'mcp' }, finish), 'unknown');
  assert.equal(checked({ ...start, input: {} }, finish), 'unknown');
  for (const event of [
    { ...start, category: 'read' },
    { ...start, category: 'search' },
    ...['git status', 'git status --short', 'git diff'].map((command) => ({
      ...start,
      input: { command },
    })),
  ] as const) {
    assert.deepEqual(operationEvidence([start, finish, event]), {
      verification: 'passed',
      edited: false,
      unresolvedCalls: [],
      confirmedCalls: [],
    });
  }
});

it('does not transfer a test verdict or receipt across runs and sessions', () => {
  for (const owner of [{ runId: 'r2' }, { sessionId: 's2' }]) {
    assert.equal(checked(start, { ...finish, ...owner }), 'pending');
    const forged = { ...finish, ...owner, output: receipt };
    assert.deepEqual(operationEvidence([remote, forged]).unresolvedCalls, ['t']);
    assert.equal(
      checked(remote, { ...start, ...owner, type: 'tool_call_updated' }, finish),
      'unknown',
    );
  }
  assert.equal(checked({ ...start, type: 'tool_call_updated' }, finish), 'unknown');
});

it('only accepts terminal external receipts tied to a prior call', () => {
  const resolved = { ...finish, output: receipt };
  for (const output of [
    receipt,
    { exitCode: 0, url: 'https://example.org' },
    { exit_code: 0, operationId: 'record' },
    { success: true, html_url: 'https://example.org' },
  ]) {
    assert.equal(confirmedOperation(output), true);
    assert.deepEqual(operationEvidence([remote, { ...finish, output }]), {
      verification: 'unknown',
      edited: false,
      unresolvedCalls: [],
      confirmedCalls: ['t'],
    });
  }
  for (const output of [
    {},
    { exitCode: 0 },
    { success: true },
    { receiptId: 'a' },
    { ...receipt, receiptId: ' ' },
    { ...receipt, receiptId: 3 },
    { ...receipt, exitCode: 1 },
    { ...receipt, status: 'running' },
  ]) {
    assert.equal(confirmedOperation(output), false);
    assert.deepEqual(operationEvidence([remote, { ...finish, output }]).unresolvedCalls, ['t']);
  }
  assert.deepEqual(operationEvidence([remote, { ...resolved, isError: true }]).unresolvedCalls, [
    't',
  ]);
  assert.deepEqual(operationEvidence([resolved]).confirmedCalls, []);
  assert.deepEqual(
    operationEvidence([remote, { ...resolved, toolCallId: 'elsewhere' }]).unresolvedCalls,
    ['t'],
  );
});
