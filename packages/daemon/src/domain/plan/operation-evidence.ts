import type { CanonicalAgentEvent, TaskRoutingReceipt } from '@agent-delegate/contracts';
import { extractToolTargets } from '../tools/tool-categorizer.js';

// An explicit test command and a matching terminal tool event are both mandatory.
// Shell pipelines or compound commands cannot attest to the test's own exit code.
export function testCommand(command: string) {
  const match =
    /^(?:node +--test|(?:pnpm|npm|bun|deno|yarn|cargo|go) +(?:run +)?test|pytest|vitest)(?: +([a-z0-9_./:@= -]+))?$/i.exec(
      command.trim(),
    );
  if (!match) return false;
  if (!match[1]) return true;
  // Do not infer execution from exit 0 on help, collection, watch, dry-run
  // or unrecognized options. Keep supported switches deliberately narrow.
  const args = match[1].trim().split(/ +/);
  return args.every((arg, i) => {
    if (!arg.startsWith('-')) return !/^(?:list|version|help|watch|dev|bench|init)$/i.test(arg);
    if (arg === '--filter' || arg === '-p') return !!args[i + 1] && !args[i + 1]!.startsWith('-');
    return /^(?:--|--run|--runInBand|--coverage|--workspace|--quiet|-q|-s|--test-concurrency=[1-9]\d*)$/.test(
      arg,
    );
  });
}

function terminalOutcome(output: unknown, external = false): 'failed' | 'unknown' | 'passed' {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return 'unknown';
  const result = output as Record<string, unknown>;
  const codes = [result.exitCode, result.exit_code].filter((c) => c !== undefined);
  if (
    result.error ||
    result.failed ||
    result.success === false ||
    result.isError ||
    codes.some((code) => typeof code === 'number' && Number.isInteger(code) && code !== 0) ||
    ['failed', 'error', 'aborted', 'cancelled', 'timed_out'].includes(String(result.status))
  )
    return 'failed';
  if (
    codes.some((code) => code !== 0) ||
    (result.status !== undefined &&
      !['completed', 'success', 'succeeded', 'passed'].includes(String(result.status)))
  )
    return 'unknown';
  if (!codes.length && !(external && result.success === true)) return 'unknown';
  return 'passed';
}

export function confirmedOperation(output: unknown) {
  if (terminalOutcome(output, true) !== 'passed') return false;
  const r = output as Record<string, unknown>;
  return [r.url, r.receiptId, r.operationId, r.html_url].some(
    (value) => typeof value === 'string' && value.trim().length > 0,
  );
}

export function operationEvidence(events: readonly CanonicalAgentEvent[]) {
  const pending = new Set<string>();
  const owners = new Map<string, { runId: string; sessionId: string }>();
  const confirmed = new Set<string>();
  const tests = new Set<string>();
  const results: TaskRoutingReceipt['verification'][] = [];
  let edited = false;
  for (const e of events) {
    if (e.type === 'tool_call_started' || e.type === 'tool_call_updated') {
      if (e.category === 'read' || e.category === 'search') continue;
      if (e.category === 'edit') {
        edited = true;
        tests.clear();
        results.length = 0;
        continue;
      }
      const cmd =
        e.category === 'bash' && !e.inputTruncated
          ? (extractToolTargets(e.toolName ?? 'shell', e.input).command ?? '')
          : '';
      if (e.type === 'tool_call_updated' && !e.input && !e.inputTruncated) continue;
      if (e.type === 'tool_call_started') {
        pending.add(e.toolCallId);
        owners.set(e.toolCallId, e);
      } else {
        const owner = owners.get(e.toolCallId);
        if (!owner || owner.runId !== e.runId || owner.sessionId !== e.sessionId) continue;
      }
      if (testCommand(cmd) && pending.has(e.toolCallId)) {
        tests.add(e.toolCallId);
      } else if (/^git (?:status|diff)(?: --short)?$/.test(cmd)) {
        pending.delete(e.toolCallId);
      } else {
        tests.clear();
        results.length = 0;
      }
    }
    if (e.type === 'tool_call_finished') {
      if (e.category === 'edit') {
        tests.clear();
        results.length = 0;
      }
      const owner = owners.get(e.toolCallId);
      if (!owner || owner.runId !== e.runId || owner.sessionId !== e.sessionId) continue;
      owners.delete(e.toolCallId);
      if (tests.delete(e.toolCallId)) {
        const outcome = e.isError ? 'failed' : terminalOutcome(e.output);
        results.push(outcome);
        if (outcome !== 'unknown') pending.delete(e.toolCallId);
      } else if (!e.isError && confirmedOperation(e.output) && pending.delete(e.toolCallId)) {
        confirmed.add(e.toolCallId);
      }
    }
  }
  const verification: TaskRoutingReceipt['verification'] = results.includes('failed')
    ? 'failed'
    : tests.size
      ? 'pending'
      : results.length && results.every((r) => r === 'passed')
        ? 'passed'
        : 'unknown';
  return { verification, edited, unresolvedCalls: [...pending], confirmedCalls: [...confirmed] };
}
