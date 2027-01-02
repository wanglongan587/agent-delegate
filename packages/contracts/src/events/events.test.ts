import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CANONICAL_AGENT_EVENT_TYPES,
  type CanonicalAgentEvent,
  CanonicalAgentEventSchema,
  DOMAIN_EVENT_PAYLOAD_SCHEMAS,
  DOMAIN_EVENT_TYPES,
  type DomainEvent,
  DomainEventSchema,
  DomainEventTypeSchema,
  EventEnvelopeSchema,
  isDefinedJsonPayload,
  isJsonSerializableValue,
  M3_DOMAIN_EVENT_TYPES,
  type M3DomainEvent,
  M3DomainEventSchema,
  M3DomainEventTypeSchema,
  M4_DOMAIN_EVENT_TYPES,
  type M4DomainEvent,
  M4DomainEventSchema,
  M4DomainEventTypeSchema,
  M5_DOMAIN_EVENT_TYPES,
  type M5DomainEvent,
  M5DomainEventSchema,
  M5DomainEventTypeSchema,
  toAgentBusEventType,
  V4_DOMAIN_EVENT_TYPES,
  type V4DomainEvent,
  V4DomainEventSchema,
  V4DomainEventTypeSchema,
  WsClientFrameSchema,
  WsServerFrameSchema,
} from './index.js';

const BASE = {
  runId: 'run_01',
  sessionId: 'ses_01',
  timestamp: '2026-11-26T09:00:00.000Z',
};

const PTR = {
  filePath: '/state/logs/run_01/agent.jsonl',
  byteOffset: 128,
  byteLength: 64,
};

describe('CanonicalAgentEvent 11-variant discriminated union', () => {
  it('parses and narrows all 11 canonical event variants including optional edge cases', () => {
    assert.equal(CANONICAL_AGENT_EVENT_TYPES.length, 11);

    const samples: unknown[] = [
      { ...BASE, type: 'turn_started', adapterId: 'claude-code' },
      { ...BASE, type: 'turn_started', adapterId: 'codex', nativeSessionId: 'thr_123' },
      { ...BASE, type: 'text_delta', delta: '' },
      { ...BASE, type: 'text_delta', delta: '你好，世界 🚀' },
      { ...BASE, type: 'thinking_delta', delta: 'Evaluating DAG...' },
      {
        ...BASE,
        type: 'tool_call_started',
        toolCallId: 'tc_1',
        toolName: 'Read',
        category: 'read',
        input: { path: 'SPEC.md' },
        rawPointer: PTR,
      },
      {
        ...BASE,
        type: 'tool_call_updated',
        toolCallId: 'tc_1',
        category: 'read',
        outputDelta: 'line 1\n',
      },
      {
        ...BASE,
        type: 'tool_call_finished',
        toolCallId: 'tc_1',
        toolName: 'Read',
        category: 'read',
        output: { lines: 10 },
        isError: false,
        rawPointer: PTR,
      },
      {
        ...BASE,
        type: 'permission_requested',
        requestId: 'req_1',
        toolName: 'Bash',
        category: 'bash',
        description: 'Run test command',
        targetPaths: ['packages/shared'],
        command: 'pnpm test',
      },
      {
        ...BASE,
        type: 'permission_resolved',
        requestId: 'req_1',
        decision: 'allow_once',
        reason: 'Approved by user',
      },
      {
        ...BASE,
        type: 'usage_updated',
        inputTokens: 1200,
        outputTokens: 350,
        cachedInputTokens: 800,
        reasoningTokens: 100,
        costUsd: 0.0125,
      },
      {
        ...BASE,
        type: 'turn_completed',
        nativeSessionId: 'ses_native_ok',
        stopReason: 'end_turn',
        durationMs: 1420.5,
      },
      {
        ...BASE,
        type: 'turn_failed',
        reason: 'error',
        message: 'Process killed by signal',
        exitCode: null,
      },
      {
        ...BASE,
        type: 'turn_failed',
        nativeSessionId: 'ses_native_fail',
        reason: 'rate_limited',
        message: '429 Too Many Requests',
        exitCode: 0,
      },
      {
        ...BASE,
        type: 'turn_failed',
        reason: 'aborted',
        message: 'Aborted by user',
      },
    ];

    const seenTypes = new Set<string>();
    for (const sample of samples) {
      const parsed: CanonicalAgentEvent = CanonicalAgentEventSchema.parse(
        JSON.parse(JSON.stringify(sample)),
      );
      seenTypes.add(parsed.type);
      assert.equal(toAgentBusEventType(parsed.type), `agent.${parsed.type}`);
    }
    assert.equal(seenTypes.size, 11);
  });

  it('rejects malformed canonical event variants and unsafe session identifiers', () => {
    const invalidEvents: unknown[] = [
      { ...BASE, type: 'unknown_event' },
      // turn_completed missing nativeSessionId or flag-injected nativeSessionId
      { ...BASE, type: 'turn_completed' },
      { ...BASE, type: 'turn_completed', nativeSessionId: '--bad' },
      // tool_call_started / finished missing rawPointer
      {
        ...BASE,
        type: 'tool_call_started',
        toolCallId: 'tc_1',
        toolName: 'Read',
        category: 'read',
      },
      { ...BASE, type: 'tool_call_finished', toolCallId: 'tc_1', category: 'read', isError: false },
      // usage_updated with negative/float/unsafe tokens or non-finite costUsd
      { ...BASE, type: 'usage_updated', inputTokens: -1, outputTokens: 0 },
      { ...BASE, type: 'usage_updated', inputTokens: 1.2, outputTokens: 0 },
      { ...BASE, type: 'usage_updated', inputTokens: 2 ** 53, outputTokens: 0 },
      { ...BASE, type: 'usage_updated', inputTokens: 0, outputTokens: 2 ** 53 },
      {
        ...BASE,
        type: 'usage_updated',
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 2 ** 53,
      },
      {
        ...BASE,
        type: 'usage_updated',
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 2 ** 53,
      },
      { ...BASE, type: 'usage_updated', inputTokens: 10, outputTokens: 10, costUsd: Infinity },
      // turn_failed with invalid reason, whitespace-only message, or unsafe exitCode
      { ...BASE, type: 'turn_failed', reason: 'timeout', message: 'Timed out' },
      { ...BASE, type: 'turn_failed', reason: 'error', message: '   ' },
      { ...BASE, type: 'turn_failed', reason: 'error', message: 'boom', exitCode: 2 ** 53 },
      // calendar roll-over timestamp rejected
      { ...BASE, timestamp: '2026-02-30T00:00:00Z', type: 'text_delta', delta: 'x' },
      // whitespace-only filePath in RawLogPointer rejected
      {
        ...BASE,
        type: 'tool_call_started',
        toolCallId: 'tc_1',
        toolName: 'Read',
        category: 'read',
        rawPointer: { filePath: '   ', byteOffset: 0, byteLength: 10 },
      },
    ];
    for (const invalid of invalidEvents) {
      assert.equal(CanonicalAgentEventSchema.safeParse(invalid).success, false);
    }

    // Valid whitespace-only streaming deltas MUST remain accepted
    assert.equal(
      CanonicalAgentEventSchema.parse({ ...BASE, type: 'text_delta', delta: '   \n' }).type,
      'text_delta',
    );
    assert.equal(
      CanonicalAgentEventSchema.parse({ ...BASE, type: 'thinking_delta', delta: '\n\t' }).type,
      'thinking_delta',
    );
    assert.equal(
      CanonicalAgentEventSchema.parse({
        ...BASE,
        type: 'tool_call_updated',
        toolCallId: 'tc_1',
        category: 'bash',
        outputDelta: '  \n',
      }).type,
      'tool_call_updated',
    );
    // Number.MAX_SAFE_INTEGER accepted for token counts
    assert.equal(
      CanonicalAgentEventSchema.parse({
        ...BASE,
        type: 'usage_updated',
        inputTokens: Number.MAX_SAFE_INTEGER,
        outputTokens: Number.MAX_SAFE_INTEGER,
      }).type,
      'usage_updated',
    );
  });
});

describe('EventEnvelope, WsClientFrame & WsServerFrame cursor bus contracts', () => {
  it('validates EventEnvelope seq_id >= 1 and nullable scope fields', () => {
    const env = EventEnvelopeSchema.parse({
      seq_id: 1,
      event_type: 'agent.turn_started',
      workspace_id: null,
      channel_id: null,
      run_id: 'run_01',
      created_at: '2026-11-26T09:00:00.000Z',
      payload: { type: 'turn_started' },
    });
    assert.equal(env.seq_id, 1);

    assert.equal(EventEnvelopeSchema.safeParse({ ...env, seq_id: 0 }).success, false);
    assert.equal(EventEnvelopeSchema.safeParse({ ...env, seq_id: -1 }).success, false);
    assert.equal(EventEnvelopeSchema.safeParse({ ...env, seq_id: 2 ** 53 }).success, false);
    assert.equal(
      EventEnvelopeSchema.parse({ ...env, seq_id: Number.MAX_SAFE_INTEGER }).seq_id,
      Number.MAX_SAFE_INTEGER,
    );

    // Payload must be present and defined (null/primitives/arrays/objects allowed; omitted or undefined rejected)
    const { payload: _omitted, ...envWithoutPayload } = env;
    assert.equal(EventEnvelopeSchema.safeParse(envWithoutPayload).success, false);
    assert.equal(EventEnvelopeSchema.safeParse({ ...env, payload: undefined }).success, false);
    assert.equal(EventEnvelopeSchema.safeParse({ ...env, payload: Number.NaN }).success, false);
    for (const validPayload of [null, false, 0, '', ['a'], { ok: true }]) {
      assert.equal(EventEnvelopeSchema.safeParse({ ...env, payload: validPayload }).success, true);
    }
  });

  it('deeply validates EventEnvelope.payload against nested non-JSON values, cycles, non-plain objects, and accepts shared DAGs', () => {
    const baseEnv = {
      seq_id: 42,
      event_type: 'agent.text_delta',
      workspace_id: 'ws_1',
      channel_id: null,
      run_id: 'run_01',
      created_at: '2026-11-26T09:00:00.000Z',
    };

    // Circular object, circular array, and indirect 2-node cycle
    const circularObj: Record<string, unknown> = { ok: true };
    circularObj.self = circularObj;

    const circularArr: unknown[] = [1];
    circularArr.push(circularArr);

    const cycleA: Record<string, unknown> = {};
    const cycleB: Record<string, unknown> = { a: cycleA };
    cycleA.b = cycleB;

    // Sparse arrays & arrays with invalid metadata/subclasses
    // eslint-disable-next-line no-sparse-arrays
    const sparseArr: unknown[] = [, , 'x'];
    const sparseWithExtra = new Array<unknown>(2);
    sparseWithExtra[1] = 'x';
    Object.defineProperty(sparseWithExtra, 'extra', { value: 1, enumerable: true });

    const arrWithExtraProp: unknown[] = [1];
    Object.defineProperty(arrWithExtraProp, 'extra', { value: 'dropped', enumerable: true });

    const arrWithSymbol: unknown[] = [1];
    Object.defineProperty(arrWithSymbol, Symbol('arrSym'), { value: 1, enumerable: true });

    const arrWithNonEnumToJson: unknown[] = [1];
    Object.defineProperty(arrWithNonEnumToJson, 'toJSON', {
      value: () => 'custom',
      enumerable: false,
    });

    class CustomArray extends Array<unknown> {}
    const customArr = new CustomArray();
    customArr.push(1);

    // Objects with custom toJSON, symbol keys, throwing getters, and revoked proxy
    const throwingToJson = {
      a: 1,
      toJSON() {
        throw new Error('boom');
      },
    };
    const bigIntToJson = {
      toJSON() {
        return 1n;
      },
    };
    const nonEnumToJson: Record<string, unknown> = { a: 1 };
    Object.defineProperty(nonEnumToJson, 'toJSON', {
      value: () => ({ replaced: true }),
      enumerable: false,
    });
    const symbolKeyedObj = { [Symbol('k')]: 1 };
    const throwingGetterObj = {
      get bad(): unknown {
        throw new Error('getter boom');
      },
    };
    const throwingGetterArr: unknown[] = [];
    Object.defineProperty(throwingGetterArr, 0, {
      get() {
        throw new Error('index getter boom');
      },
      enumerable: true,
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    class CustomBox {
      readonly value = 1;
    }

    const rejectedPayloads: Array<[string, unknown]> = [
      ['top-level undefined', undefined],
      ['top-level NaN', Number.NaN],
      ['top-level Infinity', Number.POSITIVE_INFINITY],
      ['top-level -Infinity', Number.NEGATIVE_INFINITY],
      ['top-level BigInt', 1n],
      ['top-level function', () => {}],
      ['top-level Symbol', Symbol('top')],
      ['nested { a: NaN }', { a: Number.NaN }],
      ['nested { a: Infinity }', { a: Number.POSITIVE_INFINITY }],
      ['nested { a: -Infinity }', { a: Number.NEGATIVE_INFINITY }],
      ['nested { a: undefined }', { a: undefined }],
      ['nested { a: 1n }', { a: 1n }],
      ['nested { fn: () => {} }', { fn: () => {} }],
      ['nested { s: Symbol() }', { s: Symbol('nested') }],
      ['deeply nested { deep: { arr: [1, NaN] } }', { deep: { arr: [1, Number.NaN] } }],
      ['nested array [1, NaN]', [1, Number.NaN]],
      ['nested array [1, undefined]', [1, undefined]],
      ['nested array [1n]', [1n]],
      ['nested array [() => {}]', [() => {}]],
      ['circular object', circularObj],
      ['circular array', circularArr],
      ['indirect 2-node cycle', cycleA],
      ['sparse array [, , "x"]', sparseArr],
      ['sparse array with extra prop', sparseWithExtra],
      ['array with extra enumerable prop', arrWithExtraProp],
      ['array with symbol key', arrWithSymbol],
      ['array with non-enumerable toJSON', arrWithNonEnumToJson],
      ['Array subclass instance', customArr],
      ['Map instance', new Map([['a', 1]])],
      ['Set instance', new Set([1])],
      ['RegExp instance', /abc/],
      ['Date instance', new Date('2026-11-26T09:00:00.000Z')],
      ['Error instance', new Error('err')],
      ['Uint8Array instance', new Uint8Array([1, 2, 3])],
      ['custom class instance', new CustomBox()],
      ['symbol-keyed object', symbolKeyedObj],
      ['object with throwing toJSON', throwingToJson],
      ['object with BigInt toJSON', bigIntToJson],
      ['object with non-enumerable toJSON', nonEnumToJson],
      ['object with throwing getter', throwingGetterObj],
      ['array with throwing getter', throwingGetterArr],
      ['revoked Proxy', revocable.proxy],
    ];

    for (const [label, payload] of rejectedPayloads) {
      assert.equal(
        isJsonSerializableValue(payload),
        false,
        `Expected isJsonSerializableValue to reject ${label}`,
      );
      assert.equal(
        isDefinedJsonPayload(payload),
        false,
        `Expected isDefinedJsonPayload to reject ${label}`,
      );
      assert.equal(
        EventEnvelopeSchema.safeParse({ ...baseEnv, payload }).success,
        false,
        `Expected EventEnvelopeSchema to reject ${label}`,
      );
    }

    // Shared non-circular DAG references, null-prototype plain objects, frozen values & deep trees MUST pass
    const sharedLeaf = { k: 1, tags: ['a', 'b'] };
    const diamondDag = {
      left: { ref: sharedLeaf },
      right: { ref: sharedLeaf },
      list: [sharedLeaf, sharedLeaf],
    };
    const nullProtoObj: Record<string, unknown> = Object.create(null);
    nullProtoObj.key = 'value';
    nullProtoObj.nested = [1, true, null];

    const frozenObj = Object.freeze({
      nested: Object.freeze([1, 'two', Object.freeze({ ok: true })]),
    });

    // Deeply nested acyclic chain (250 levels) must serialize cleanly even on Windows 1MB stacks
    let nestedChain: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 250; i += 1) {
      nestedChain = { next: nestedChain };
    }

    // Extra-deep acyclic chain (2000 levels) must not stack-overflow iterative validation
    let deepChain: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 2000; i += 1) {
      deepChain = { next: deepChain };
    }

    const validPayloads: Array<[string, unknown]> = [
      ['null', null],
      ['boolean false', false],
      ['boolean true', true],
      ['zero', 0],
      ['negative zero', -0],
      ['finite float', 3.14159],
      ['empty string', ''],
      ['unicode string', '你好 🚀'],
      ['array with null & primitives', [1, null, true, 'x']],
      ['nested plain object', { nested: { ok: true, arr: [1, { b: null }] } }],
      ['shared non-circular DAG', diamondDag],
      ['null-prototype object', nullProtoObj],
      ['recursively frozen object', frozenObj],
      ['deeply nested 250-level object', nestedChain],
    ];

    for (const [label, payload] of validPayloads) {
      assert.equal(
        isJsonSerializableValue(payload),
        true,
        `Expected isJsonSerializableValue to accept ${label}`,
      );
      const parsed = EventEnvelopeSchema.safeParse({ ...baseEnv, payload });
      assert.equal(parsed.success, true, `Expected EventEnvelopeSchema to accept ${label}`);
      // Every accepted envelope MUST serialize cleanly via JSON.stringify
      assert.doesNotThrow(() => JSON.stringify(parsed.success ? parsed.data : null));
    }

    assert.equal(
      isJsonSerializableValue(deepChain),
      true,
      'Expected iterative isJsonSerializableValue to accept 2000-level object without stack overflow',
    );
    assert.equal(
      EventEnvelopeSchema.safeParse({ ...baseEnv, payload: deepChain }).success,
      true,
      'Expected EventEnvelopeSchema to accept 2000-level object without stack overflow',
    );
  });

  it('validates all WsClientFrame and WsServerFrame variants including cursor bounds and truncation invariants', () => {
    assert.equal(WsClientFrameSchema.parse({ type: 'auth', token: 'secret' }).type, 'auth');
    assert.equal(
      WsClientFrameSchema.parse({ type: 'auth', token: 'secret', after_seq: 0 }).type,
      'auth',
    );
    assert.equal(
      WsClientFrameSchema.parse({
        type: 'auth',
        token: 'secret',
        after_seq: Number.MAX_SAFE_INTEGER,
      }).type,
      'auth',
    );
    assert.equal(WsClientFrameSchema.parse({ type: 'subscribe', after_seq: 0 }).type, 'subscribe');
    assert.equal(WsClientFrameSchema.parse({ type: 'ping' }).type, 'ping');

    assert.equal(WsClientFrameSchema.safeParse({ type: 'auth', token: '' }).success, false);
    assert.equal(WsClientFrameSchema.safeParse({ type: 'auth', token: '   ' }).success, false);
    assert.equal(
      WsClientFrameSchema.safeParse({ type: 'auth', token: 'secret', after_seq: 2 ** 53 }).success,
      false,
    );
    assert.equal(
      WsClientFrameSchema.safeParse({ type: 'subscribe', after_seq: -1 }).success,
      false,
    );
    assert.equal(
      WsClientFrameSchema.safeParse({ type: 'subscribe', after_seq: 1.5 }).success,
      false,
    );
    assert.equal(
      WsClientFrameSchema.safeParse({ type: 'subscribe', after_seq: 2 ** 53 }).success,
      false,
    );

    // Server frames: 0 is valid on empty log for authenticated & replay_complete
    assert.equal(
      WsServerFrameSchema.parse({ type: 'authenticated', latest_seq_id: 0 }).type,
      'authenticated',
    );
    assert.equal(
      WsServerFrameSchema.parse({
        type: 'authenticated',
        latest_seq_id: Number.MAX_SAFE_INTEGER,
      }).type,
      'authenticated',
    );
    assert.equal(
      WsServerFrameSchema.safeParse({ type: 'authenticated', latest_seq_id: 2 ** 53 }).success,
      false,
    );
    assert.equal(
      WsServerFrameSchema.parse({ type: 'replay_complete', through_seq_id: 0 }).type,
      'replay_complete',
    );
    assert.equal(
      WsServerFrameSchema.safeParse({ type: 'replay_complete', through_seq_id: 2 ** 53 }).success,
      false,
    );
    assert.equal(
      WsServerFrameSchema.parse({
        type: 'replay_truncated',
        requested_after_seq: 0,
        earliest_seq_id: 10,
        latest_seq_id: 50,
      }).type,
      'replay_truncated',
    );
    assert.equal(WsServerFrameSchema.parse({ type: 'pong' }).type, 'pong');
    assert.equal(
      WsServerFrameSchema.parse({
        type: 'error',
        code: 'UNAUTHORIZED',
        message: 'Invalid token',
      }).type,
      'error',
    );

    // replay_truncated ordering & safe integer rejections
    for (const badTruncated of [
      { type: 'replay_truncated', requested_after_seq: 0, earliest_seq_id: 0, latest_seq_id: 10 },
      { type: 'replay_truncated', requested_after_seq: 0, earliest_seq_id: 50, latest_seq_id: 10 },
      { type: 'replay_truncated', requested_after_seq: 10, earliest_seq_id: 10, latest_seq_id: 50 },
      { type: 'replay_truncated', requested_after_seq: 15, earliest_seq_id: 10, latest_seq_id: 50 },
      {
        type: 'replay_truncated',
        requested_after_seq: 0,
        earliest_seq_id: 10,
        latest_seq_id: 2 ** 53,
      },
    ]) {
      assert.equal(
        WsServerFrameSchema.safeParse(badTruncated).success,
        false,
        `Expected WsServerFrameSchema to reject: ${JSON.stringify(badTruncated)}`,
      );
    }
  });
});

describe('W2-M3 Domain Event discriminated union contracts', () => {
  it('parses and narrows all 13 M3 domain event types and validates EventEnvelope compatibility', () => {
    assert.equal(M3_DOMAIN_EVENT_TYPES.length, 13);
    for (const t of M3_DOMAIN_EVENT_TYPES) {
      assert.equal(M3DomainEventTypeSchema.parse(t), t);
    }

    const now = '2026-11-29T14:00:00.000Z';
    const workspace = {
      id: 'ws_1',
      name: 'Main Repo',
      repoPath: '/repo',
      defaultBranch: 'main',
      defaultTrustMode: 'sandbox_smart' as const,
      worktreeInitHook: null,
      memoryPath: '/state/memories/workspaces/ws_1.md',
      linkedRepoDocPaths: [],
      createdAt: now,
      updatedAt: now,
    };
    const memory = {
      workspaceId: 'ws_1',
      filePath: '/state/memories/workspaces/ws_1.md',
      contentMarkdown: '# Memory',
      syncedRepoDocPath: null,
      updatedAt: now,
    };
    const agent = {
      id: 'agent_1',
      displayName: 'Planner',
      avatar: null,
      specialtySummary: 'Architecture',
      adapterId: 'claude-code' as const,
      model: null,
      personaPrompt: 'Plan carefully.',
      skillIds: ['skill_1'],
      mcpRefs: [],
      defaultTrustMode: 'sandbox_smart' as const,
      memoPath: '/state/memories/agents/agent_1.md',
      isBuiltinPreset: true,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };
    const memo = {
      rosterAgentId: 'agent_1',
      filePath: '/state/memories/agents/agent_1.md',
      contentMarkdown: 'Prefers small steps.',
      updatedAt: now,
    };
    const skill = {
      id: 'skill_1',
      name: 'tdd',
      description: 'TDD',
      skillMdPath: '/state/skills/tdd/SKILL.md',
      source: 'builtin' as const,
      originPath: null,
      hasTemplates: false,
      createdAt: now,
      updatedAt: now,
    };

    const events: unknown[] = [
      { event_type: 'workspace.created', payload: { workspace } },
      { event_type: 'workspace.updated', payload: { workspace } },
      { event_type: 'workspace.deleted', payload: { workspaceId: 'ws_1' } },
      { event_type: 'workspace.memory_updated', payload: { memory, action: 'updated' } },
      { event_type: 'roster_agent.created', payload: { agent } },
      { event_type: 'roster_agent.updated', payload: { agent } },
      { event_type: 'roster_agent.deleted', payload: { rosterAgentId: 'agent_1' } },
      { event_type: 'roster_agent.memo_updated', payload: { memo } },
      { event_type: 'skill.created', payload: { skill } },
      { event_type: 'skill.updated', payload: { skill } },
      { event_type: 'skill.deleted', payload: { skillId: 'skill_1' } },
      { event_type: 'skill.imported', payload: { skill } },
      {
        event_type: 'presets.initialized',
        payload: {
          createdSkillIds: ['skill_1'],
          createdAgentIds: ['agent_1'],
          updatedAgentIds: [],
        },
      },
    ];

    const seen = new Set<string>();
    for (const [idx, rawEvent] of events.entries()) {
      const parsed: M3DomainEvent = M3DomainEventSchema.parse(rawEvent);
      seen.add(parsed.event_type);

      const envelope = EventEnvelopeSchema.parse({
        seq_id: idx + 1,
        event_type: parsed.event_type,
        workspace_id: parsed.event_type.startsWith('workspace.') ? 'ws_1' : null,
        channel_id: null,
        run_id: null,
        created_at: now,
        payload: parsed.payload,
      });
      assert.equal(envelope.event_type, parsed.event_type);
    }
    assert.equal(seen.size, 13);

    // Rejects mismatched event_type / invalid action / unknown event_type
    assert.equal(
      M3DomainEventSchema.safeParse({ event_type: 'workspace.unknown', payload: {} }).success,
      false,
    );
    assert.equal(
      M3DomainEventSchema.safeParse({
        event_type: 'workspace.memory_updated',
        payload: { memory, action: 'invalid_action' },
      }).success,
      false,
    );
    assert.equal(
      M3DomainEventSchema.safeParse({
        event_type: 'workspace.deleted',
        payload: { workspaceId: '../bad' },
      }).success,
      false,
    );
  });
});

describe('W2-M4 Domain Event discriminated union contracts', () => {
  it('parses and narrows all 9 M4 domain event types, combined DomainEventSchema, and EventEnvelope compatibility', () => {
    assert.equal(M4_DOMAIN_EVENT_TYPES.length, 9);
    for (const t of M4_DOMAIN_EVENT_TYPES) {
      assert.equal(M4DomainEventTypeSchema.parse(t), t);
      assert.equal(DomainEventTypeSchema.parse(t), t);
    }
    assert.equal(
      DOMAIN_EVENT_TYPES.length,
      M3_DOMAIN_EVENT_TYPES.length +
        M4_DOMAIN_EVENT_TYPES.length +
        M5_DOMAIN_EVENT_TYPES.length +
        V4_DOMAIN_EVENT_TYPES.length,
    );

    const now = '2026-11-29T16:00:00.000Z';
    const groupChannel = {
      id: 'ch_group_1',
      workspaceId: 'ws_1',
      type: 'group' as const,
      title: 'Design Room',
      defaultResponderMode: 'auto' as const,
      defaultResponderMemberId: null,
      createdAt: now,
      updatedAt: now,
    };
    const member = {
      channelId: 'ch_group_1',
      rosterAgentId: 'agent_1',
      roleInRoom: 'Architect',
      addedAt: now,
    };
    const message = {
      id: 42,
      channelId: 'ch_group_1',
      senderType: 'agent' as const,
      senderAgentId: 'agent_1',
      content: 'Let us converge on Zod v4 schemas.',
      metadata: { runId: 'run_1', adapterId: 'codex' as const },
      createdAt: now,
    };

    const events: unknown[] = [
      { event_type: 'channel.created', payload: { channel: groupChannel } },
      { event_type: 'channel.updated', payload: { channel: groupChannel } },
      { event_type: 'channel.deleted', payload: { channelId: 'ch_group_1', workspaceId: 'ws_1' } },
      { event_type: 'channel.member_added', payload: { member } },
      { event_type: 'channel.member_updated', payload: { member } },
      {
        event_type: 'channel.member_removed',
        payload: { channelId: 'ch_group_1', rosterAgentId: 'agent_1' },
      },
      { event_type: 'message.created', payload: { message } },
      {
        event_type: 'group.routing_decision',
        payload: {
          channelId: 'ch_group_1',
          tier: 'L1',
          decision: {
            nextSpeakerIds: ['agent_1'],
            target: 'agent_1',
            confidence: 'high',
            reason: 'Architect has context.',
          },
        },
      },
      {
        event_type: 'group.turn_state',
        payload: {
          channelId: 'ch_group_1',
          state: 'started',
          rosterAgentId: 'agent_1',
          runId: 'run_1',
          sessionId: 'grp_ch_group_1_agent_1',
          adapterId: 'codex',
          messageId: null,
          error: null,
          failureReason: null,
        },
      },
      {
        event_type: 'group.turn_state',
        payload: {
          channelId: 'ch_group_1',
          state: 'idle',
        },
      },
    ];

    const seen = new Set<string>();
    for (const [idx, rawEvent] of events.entries()) {
      const parsed: M4DomainEvent = M4DomainEventSchema.parse(rawEvent);
      const combined: DomainEvent = DomainEventSchema.parse(rawEvent);
      assert.equal(combined.event_type, parsed.event_type);
      seen.add(parsed.event_type);

      const envelope = EventEnvelopeSchema.parse({
        seq_id: idx + 1,
        event_type: parsed.event_type,
        workspace_id: 'ws_1',
        channel_id: 'ch_group_1',
        run_id: null,
        created_at: now,
        payload: parsed.payload,
      });
      assert.equal(envelope.event_type, parsed.event_type);
    }
    assert.equal(seen.size, 9);

    // Rejects invalid tiers, states, messageIds, and mismatched payloads
    for (const badEvent of [
      { event_type: 'channel.unknown', payload: {} },
      {
        event_type: 'group.routing_decision',
        payload: {
          channelId: 'ch_group_1',
          tier: 'L3',
          decision: { nextSpeakerIds: [], reason: 'bad' },
        },
      },
      {
        event_type: 'group.turn_state',
        payload: {
          channelId: 'ch_group_1',
          state: 'queued',
        },
      },
      {
        event_type: 'group.turn_state',
        payload: {
          channelId: 'ch_group_1',
          state: 'completed',
          messageId: 0,
        },
      },
      {
        event_type: 'channel.deleted',
        payload: { channelId: '../bad', workspaceId: 'ws_1' },
      },
    ]) {
      assert.equal(
        M4DomainEventSchema.safeParse(badEvent).success,
        false,
        `Expected M4DomainEventSchema to reject: ${JSON.stringify(badEvent)}`,
      );
    }
  });
});

describe('W2-M5 Domain Event discriminated union contracts', () => {
  it('parses and narrows all 18 M5 domain event types, DOMAIN_EVENT_PAYLOAD_SCHEMAS, DomainEventSchema, and EventEnvelope compatibility', () => {
    assert.equal(M5_DOMAIN_EVENT_TYPES.length, 18);
    assert.ok(M5_DOMAIN_EVENT_TYPES.includes('plan.proposal_rejected'));
    assert.ok(M5_DOMAIN_EVENT_TYPES.includes('plan.high_risk_fuse_triggered'));
    assert.ok(M5_DOMAIN_EVENT_TYPES.includes('tournament.updated'));
    for (const t of M5_DOMAIN_EVENT_TYPES) {
      assert.equal(M5DomainEventTypeSchema.parse(t), t);
      assert.equal(DomainEventTypeSchema.parse(t), t);
      assert.ok(t in DOMAIN_EVENT_PAYLOAD_SCHEMAS, `Missing payload schema for ${t}`);
    }
    for (const t of DOMAIN_EVENT_TYPES) {
      assert.ok(t in DOMAIN_EVENT_PAYLOAD_SCHEMAS, `Missing payload schema for ${t}`);
    }

    const now = '2026-11-29T18:00:00.000Z';
    const plan = {
      id: 'plan_1',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_planner_1',
      requirementCardId: 'card_1',
      plannerAgentId: 'agent_planner',
      title: 'M5 Plan',
      summary: 'Implement reactive DAG engine.',
      status: 'running' as const,
      targetBranch: 'main',
      baseRef: 'deadbeef',
      baselineMode: 'clean_head' as const,
      dirtySnapshotCommit: null,
      integrationBranch: 'integration/plan_1',
      integrationWorktreePath: '/state/worktrees/integration/plan_1',
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: now,
      mergedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const subtask = {
      id: 'st_1',
      planId: 'plan_1',
      title: 'Task 1',
      prompt: 'Build task 1',
      dependsOn: [],
      assigneeRosterId: 'agent_1',
      ephemeralSpec: null,
      allowPaths: ['packages/daemon/src/planner'],
      verifyCommand: 'pnpm test',
      optional: false,
      status: 'awaiting_review' as const,
      baseCommit: 'deadbeef',
      subtaskBranch: 'subtask/plan_1/st_1',
      subtaskWorktreePath: '/state/worktrees/subtasks/plan_1/st_1',
      cliSessionId: 'cli_1',
      sandboxPath: '/state/sandboxes/sub_1',
      latestSummary: 'Implemented task 1',
      latestReviewFeedback: null,
      mergedCommit: null,
      createdAt: now,
      updatedAt: now,
    };
    const run = {
      id: 'srun_1',
      subtaskId: 'st_1',
      processRunId: 'prun_1',
      attemptNumber: 1,
      adapterId: 'codex' as const,
      cliSessionId: 'cli_1',
      status: 'completed' as const,
      summary: 'Completed cleanly',
      verifyExitCode: 0,
      verifyOutputTail: 'ok',
      outOfScopePaths: [],
      reviewerFeedback: null,
      failureReason: null,
      errorMessage: null,
      startedAt: now,
      finishedAt: now,
    };
    const integrationWorktree = {
      planId: 'plan_1',
      workspaceId: 'ws_1',
      repoPath: '/repos/agent-delegate',
      targetBranch: 'main',
      baseRef: 'deadbeef',
      baselineMode: 'clean_head' as const,
      dirtySnapshotCommit: null,
      branchName: 'integration/plan_1',
      worktreePath: '/state/worktrees/integration/plan_1',
      status: 'active' as const,
      createdAt: now,
      cleanedAt: null,
    };
    const subtaskWorktree = {
      subtaskId: 'st_1',
      planId: 'plan_1',
      integrationBranch: 'integration/plan_1',
      baseCommit: 'deadbeef',
      branchName: 'subtask/plan_1/st_1',
      worktreePath: '/state/worktrees/subtasks/plan_1/st_1',
      allowPaths: ['packages/daemon/src/planner'],
      status: 'active' as const,
      createdAt: now,
      cleanedAt: null,
    };

    const events: unknown[] = [
      { event_type: 'plan.created', payload: { plan, subtasks: [subtask] } },
      {
        event_type: 'plan.updated',
        payload: { plan, updatedSubtaskIds: ['st_1'], cancelledSubtaskIds: [] },
      },
      {
        event_type: 'plan.status_changed',
        payload: {
          planId: 'plan_1',
          workspaceId: 'ws_1',
          plannerChannelId: 'ch_planner_1',
          previousStatus: 'awaiting_approval',
          status: 'running',
          reason: 'User approved plan.',
        },
      },
      {
        event_type: 'plan.merged',
        payload: {
          plan: { ...plan, status: 'merged', mergedAt: now },
          mergedCommit: '1234abcd',
          targetBranch: 'main',
        },
      },
      {
        event_type: 'plan.pr_created',
        payload: {
          planId: 'plan_1',
          workspaceId: 'ws_1',
          headBranch: 'integration/plan_1',
          baseBranch: 'main',
          prUrl: 'https://github.com/org/repo/pull/7',
          prNumber: 7,
        },
      },
      {
        event_type: 'plan.planner_wakeup',
        payload: {
          workspaceId: 'ws_1',
          plannerChannelId: 'ch_planner_1',
          planId: 'plan_1',
          trigger: 'plan_approved',
          summary: 'Plan approved; initial subtasks dispatched.',
        },
      },
      {
        event_type: 'plan.high_risk_fuse_triggered',
        payload: {
          planId: 'plan_1',
          workspaceId: 'ws_1',
          subtaskId: 'st_1',
          stage: 'pre_verify',
          permissionRequestId: 'perm_1',
          report: {
            triggered: true,
            fingerprint: 'fp_abc123',
            hits: [
              {
                category: 'ci_workflow',
                filePath: '.github/workflows/ci.yml',
                detail: 'CI workflow modified',
              },
            ],
            inspectedFilesCount: 1,
          },
        },
      },
      {
        event_type: 'subtask.status_changed',
        payload: {
          planId: 'plan_1',
          subtask,
          previousStatus: 'running',
        },
      },
      {
        event_type: 'subtask.review_recorded',
        payload: {
          planId: 'plan_1',
          subtask: { ...subtask, status: 'merged', mergedCommit: 'abcd1234' },
          verdict: 'accept_and_merge',
          reviewerFeedback: 'Looks good.',
          mergedCommit: 'abcd1234',
        },
      },
      {
        event_type: 'subtask_run.started',
        payload: {
          planId: 'plan_1',
          subtaskId: 'st_1',
          run: { ...run, status: 'running', finishedAt: null },
        },
      },
      {
        event_type: 'subtask_run.finished',
        payload: {
          planId: 'plan_1',
          subtaskId: 'st_1',
          run,
        },
      },
      {
        event_type: 'subtask_run.output',
        payload: {
          planId: 'plan_1',
          subtaskId: 'st_1',
          runId: 'run_1',
          event: {
            runId: 'run_1',
            sessionId: 'sub_1',
            timestamp: now,
            type: 'text_delta',
            delta: 'Working on task...',
          },
        },
      },
      {
        event_type: 'worktree.integration_created',
        payload: { integrationWorktree },
      },
      {
        event_type: 'worktree.subtask_created',
        payload: { subtaskWorktree },
      },
      {
        event_type: 'worktree.merge_conflict',
        payload: {
          planId: 'plan_1',
          subtaskId: 'st_1',
          integrationBranch: 'integration/plan_1',
          subtaskBranch: 'subtask/plan_1/st_1',
          conflictFiles: ['src/index.ts'],
        },
      },
      {
        event_type: 'worktree.cleaned',
        payload: {
          planId: 'plan_1',
          subtaskId: 'st_1',
          worktreePath: '/state/worktrees/subtasks/plan_1/st_1',
          branchName: 'subtask/plan_1/st_1',
        },
      },
      {
        event_type: 'tournament.updated',
        payload: {
          tournament: {
            id: 'trn_1',
            workspaceId: 'ws_1',
            channelId: 'ch_planner_1',
            title: 'Proto Tournament',
            prompt: 'Compare implementations',
            baseRef: 'deadbeef',
            status: 'ready',
            createdAt: now,
            updatedAt: now,
          },
        },
      },
    ];

    const seen = new Set<string>();
    for (const [idx, rawEvent] of events.entries()) {
      const parsed: M5DomainEvent = M5DomainEventSchema.parse(rawEvent);
      const combined: DomainEvent = DomainEventSchema.parse(rawEvent);
      assert.equal(combined.event_type, parsed.event_type);
      const payloadSchema = DOMAIN_EVENT_PAYLOAD_SCHEMAS[parsed.event_type];
      assert.equal(payloadSchema.safeParse(parsed.payload).success, true);
      seen.add(parsed.event_type);

      const envelope = EventEnvelopeSchema.parse({
        seq_id: idx + 1,
        event_type: parsed.event_type,
        workspace_id: 'ws_1',
        channel_id: 'ch_planner_1',
        run_id: null,
        created_at: now,
        payload: parsed.payload,
      });
      assert.equal(envelope.event_type, parsed.event_type);
    }
    assert.equal(seen.size, 17);

    // Rejects invalid PlannerWakeupTrigger, invalid status, bad IDs
    for (const badEvent of [
      {
        event_type: 'plan.planner_wakeup',
        payload: {
          workspaceId: 'ws_1',
          plannerChannelId: 'ch_planner_1',
          planId: 'plan_1',
          trigger: 'invalid_trigger',
        },
      },
      {
        event_type: 'plan.status_changed',
        payload: {
          planId: '../bad',
          workspaceId: 'ws_1',
          plannerChannelId: 'ch_planner_1',
          previousStatus: 'awaiting_approval',
          status: 'running',
        },
      },
      {
        event_type: 'subtask.review_recorded',
        payload: {
          planId: 'plan_1',
          subtask,
          verdict: 'approve_now',
          reviewerFeedback: null,
          mergedCommit: null,
        },
      },
    ]) {
      assert.equal(
        M5DomainEventSchema.safeParse(badEvent).success,
        false,
        `Expected M5DomainEventSchema to reject: ${JSON.stringify(badEvent)}`,
      );
    }
  });
});

describe('v4 Domain Event discriminated union contracts', () => {
  it('parses and narrows all v4 domain event types, DOMAIN_EVENT_PAYLOAD_SCHEMAS, DomainEventSchema, and EventEnvelope compatibility', () => {
    assert.equal(V4_DOMAIN_EVENT_TYPES.length, 7);
    for (const t of V4_DOMAIN_EVENT_TYPES) {
      assert.equal(V4DomainEventTypeSchema.parse(t), t);
      assert.equal(DomainEventTypeSchema.parse(t), t);
      assert.ok(t in DOMAIN_EVENT_PAYLOAD_SCHEMAS, `Missing payload schema for ${t}`);
    }

    const now = '2026-12-04T09:00:00.000Z';

    const events: unknown[] = [
      {
        event_type: 'workspace.memory_conflict',
        payload: { workspaceId: 'ws_1', entryId: 'mem_1', resolved: false },
      },
      {
        event_type: 'workspace.files_changed',
        payload: {
          workspaceId: 'ws_1',
          channelId: 'ch_1',
          runId: 'run_1',
          paths: ['packages/shared/src/index.ts'],
          sourceTool: 'Edit',
        },
      },
      {
        event_type: 'workspace.prompt_budget_evaluated',
        payload: {
          workspaceId: 'ws_1',
          channelId: 'ch_1',
          runId: 'run_1',
          sessionId: 'sess_1',
          adapterId: 'codex',
          systemPromptBytes: 5120,
          softBudgetBytes: 6144,
          overBudget: false,
          offloadedSections: [],
          mountedSkillNames: ['tdd'],
          mountedSkillPaths: ['/state/sessions/sess_1/skills/tdd/SKILL.md'],
          onDemandDocPaths: ['docs/README.md'],
        },
      },
      {
        event_type: 'workspace.prompt_budget_exceeded',
        payload: {
          workspaceId: 'ws_1',
          channelId: null,
          runId: 'run_2',
          sessionId: 'sess_2',
          adapterId: 'claude-code',
          systemPromptBytes: 7200,
          softBudgetBytes: 6144,
          excessBytes: 1056,
          offloadedSections: ['workspaceMemory'],
          onDemandRoutingCount: 2,
        },
      },
      {
        event_type: 'workspace.lesson_promotion_ready',
        payload: {
          workspaceId: 'ws_1',
          lesson: {
            id: 'les_1',
            workspaceId: 'ws_1',
            patternKey: 'unref_timer',
            title: 'T',
            category: 'c',
            ruleSummary: 'R',
            rootCause: 'X',
            suggestedCheckScript: 'P',
            howToFix: 'F',
            distinctDays: ['2026-12-27', '2026-12-28', '2026-12-29'],
            observationCount: 3,
            status: 'promotion_ready',
            samples: [],
            promotedAt: now,
            hardenedAt: null,
            createdAt: now,
            updatedAt: now,
          },
          inboxCardDraft: {
            title: 'Seen 3x',
            summary: '3d',
            distinctDaysCount: 3,
            observationCount: 3,
            suggestedCheckScript: 'P',
            howToFix: 'F',
          },
          suggestedCheckScript: 'P',
          howToFix: 'F',
        },
      },
      {
        event_type: 'channel.queue_updated',
        payload: {
          workspaceId: 'ws_1',
          channelId: 'ch_1',
          queuedCount: 2,
          queuedRunIds: ['run_2', 'run_3'],
        },
      },
      {
        event_type: 'worktree.snapshot_updated',
        payload: {
          workspaceId: 'ws_1',
          snapshotId: 'wts_1',
          state: 'active',
          activeCount: 3,
        },
      },
    ];

    const seen = new Set<string>();
    for (const [idx, rawEvent] of events.entries()) {
      const parsed: V4DomainEvent = V4DomainEventSchema.parse(rawEvent);
      const combined: DomainEvent = DomainEventSchema.parse(rawEvent);
      assert.equal(combined.event_type, parsed.event_type);
      const payloadSchema = DOMAIN_EVENT_PAYLOAD_SCHEMAS[parsed.event_type];
      assert.equal(payloadSchema.safeParse(parsed.payload).success, true);
      seen.add(parsed.event_type);

      const envelope = EventEnvelopeSchema.parse({
        seq_id: idx + 1,
        event_type: parsed.event_type,
        workspace_id: 'ws_1',
        channel_id: null,
        run_id: null,
        created_at: now,
        payload: parsed.payload,
      });
      assert.equal(envelope.event_type, parsed.event_type);
    }
    assert.equal(seen.size, V4_DOMAIN_EVENT_TYPES.length);

    // Rejects invalid snapshot state, negative counts, and malformed prompt budget events
    for (const badEvent of [
      {
        event_type: 'channel.queue_updated',
        payload: {
          workspaceId: 'ws_1',
          channelId: 'ch_1',
          queuedCount: -1,
          queuedRunIds: [],
        },
      },
      {
        event_type: 'worktree.snapshot_updated',
        payload: {
          workspaceId: 'ws_1',
          snapshotId: 'wts_1',
          state: 'unknown',
          activeCount: 0,
        },
      },
      {
        event_type: 'workspace.prompt_budget_evaluated',
        payload: {
          workspaceId: 'ws_1',
          channelId: null,
          runId: 'run_1',
          sessionId: '../escape',
          adapterId: 'codex',
          systemPromptBytes: 100,
          softBudgetBytes: 6144,
          overBudget: false,
          offloadedSections: [],
          mountedSkillNames: [],
          mountedSkillPaths: [],
          onDemandDocPaths: [],
        },
      },
      {
        event_type: 'workspace.prompt_budget_exceeded',
        payload: {
          workspaceId: 'ws_1',
          channelId: null,
          runId: 'run_1',
          sessionId: 'sess_1',
          adapterId: 'codex',
          systemPromptBytes: 6144,
          softBudgetBytes: 6144,
          excessBytes: 0,
          offloadedSections: [],
          onDemandRoutingCount: 0,
        },
      },
      {
        event_type: 'workspace.lesson_promotion_ready',
        payload: {
          workspaceId: '../bad',
        },
      },
    ]) {
      assert.equal(
        V4DomainEventSchema.safeParse(badEvent).success,
        false,
        `Expected V4DomainEventSchema to reject: ${JSON.stringify(badEvent)}`,
      );
    }
  });
});
