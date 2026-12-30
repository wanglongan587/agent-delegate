import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type AdapterId,
  type DoctorReport,
  GROUP_ROUTE_EVERYONE,
  type GroupRoom,
  type Message,
  type RosterAgent,
} from '@agent-delegate/contracts';
import {
  buildL1RouterSessionId,
  buildOpenMausPrompt,
  DEFAULT_L1_ADAPTER_PREFERENCE,
  DEFAULT_L1_FAST_MODELS,
  detectRoutingScenarioMarker,
  extractResponseContentFromL2Json,
  normalizeRouterMember,
  parseJsonObjectFromText,
  resolveL1RouterModel,
  sanitizeOpenMausDecision,
} from './openmaus-routing-policy.js';

function makeAgent(overrides: Partial<RosterAgent> = {}): RosterAgent {
  return {
    id: 'ag_lead',
    displayName: 'Lead Architect',
    avatar: null,
    monogram: 'LA',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: 'Architecture & distributed systems',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'high',
    personaPrompt: 'You are Lead Architect.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    permissionMode: 'workspace_write',
    executionTarget: 'headless_cli',
    memoPath: null,
    isBuiltinPreset: false,
    enabled: true,
    defaultStance: 'neutral',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as RosterAgent;
}

function makeRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    id: 'room_alpha',
    type: 'group',
    workspaceId: 'ws_1',
    title: 'Backend RFC',
    roomMode: 'rfc',
    goalSummary: 'Decide storage layout',
    directorConfig: {
      maxRounds: 4,
      autoSummarizeOnConsensus: true,
      consensusPolicy: 'majority',
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as GroupRoom;
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 1,
    channelId: 'room_alpha',
    senderType: 'user',
    senderAgentId: null,
    content: 'Hello team',
    metadata: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as Message;
}

function makeDoctorReport(
  adapters: ReadonlyArray<{
    readonly adapterId: AdapterId;
    readonly availableModels: readonly string[];
  }>,
): DoctorReport {
  return {
    ok: true,
    scannedAt: '2026-01-01T00:00:00.000Z',
    host: {
      platform: 'linux',
      arch: 'x64',
      release: '6.0',
      nodeVersion: 'v22.19.0',
      isWsl: false,
    },
    supervisorBackend: 'process_group',
    sqliteWal: true,
    stateDir: '/tmp/state',
    git: { installed: true, executablePath: '/usr/bin/git', version: '2.45.0' },
    adapters: adapters.map((entry) => ({
      adapterId: entry.adapterId,
      installed: true,
      executablePath: `/bin/${entry.adapterId}`,
      version: '1.0.0',
      authStatus: 'authenticated' as const,
      availableModels: [...entry.availableModels],
      capabilities: {
        interactiveApproval: true,
        mcpStreamableHttp: true,
        mcpStdio: true,
        persistentProcess: true,
      },
    })),
  };
}

describe('openmaus-routing-policy', () => {
  it('exposes stable default L1 preferences and fast model fallbacks', () => {
    assert.deepEqual(DEFAULT_L1_ADAPTER_PREFERENCE, [
      'claude-code',
      'antigravity',
      'pi',
      'codex',
      'opencode',
    ]);
    assert.equal(DEFAULT_L1_FAST_MODELS['claude-code'], 'haiku');
    assert.equal(DEFAULT_L1_FAST_MODELS.codex, 'gpt-5.1-codex-mini');
  });

  it('normalizes plain RosterAgent and descriptor inputs', () => {
    const agent = makeAgent();
    assert.deepEqual(normalizeRouterMember(agent), { agent, roleInRoom: null });
    assert.deepEqual(normalizeRouterMember({ agent }), { agent, roleInRoom: null });
    assert.deepEqual(normalizeRouterMember({ agent, roleInRoom: 'Reviewer' }), {
      agent,
      roleInRoom: 'Reviewer',
    });
  });

  it('builds deterministic L1 router session IDs with boundary hashing', () => {
    assert.equal(
      buildL1RouterSessionId('room_alpha-01', 'claude-code'),
      'l1_warm_router_room_alpha-01_claude-code',
    );

    const exact56 = 'a'.repeat(56);
    assert.equal(buildL1RouterSessionId(exact56, 'pi'), `l1_warm_router_${exact56}_pi`);

    const over56 = 'b'.repeat(57);
    const hashedOver56 = buildL1RouterSessionId(over56, 'pi');
    assert.match(hashedOver56, /^l1_warm_router_b{32}_[0-9a-f]{10}_pi$/);

    const nonAscii = buildL1RouterSessionId('room/中文:1', 'codex');
    assert.match(nonAscii, /^l1_warm_router_room____1_[0-9a-f]{10}_codex$/);
    assert.notEqual(
      buildL1RouterSessionId('room/a', 'codex'),
      buildL1RouterSessionId('room:a', 'codex'),
    );

    const emptyId = buildL1RouterSessionId('', 'opencode');
    assert.match(emptyId, /^l1_warm_router_room_[0-9a-f]{10}_opencode$/);
  });

  it('resolves L1 fast router models across all adapter families', () => {
    assert.equal(
      resolveL1RouterModel({
        adapterId: 'claude-code',
        explicitL1Model: '  claude-haiku-custom  ',
      }),
      'claude-haiku-custom',
    );
    assert.equal(resolveL1RouterModel({ adapterId: 'antigravity', doctorReport: null }), undefined);
    assert.equal(
      resolveL1RouterModel({
        adapterId: 'pi',
        doctorReport: undefined,
        memberFallbackModel: 'm_fb',
      }),
      'm_fb',
    );
    assert.equal(
      resolveL1RouterModel({
        adapterId: 'opencode',
        doctorReport: makeDoctorReport([{ adapterId: 'pi', availableModels: ['qwen-fast'] }]),
      }),
      undefined,
    );

    const report = makeDoctorReport([
      { adapterId: 'claude-code', availableModels: ['claude-sonnet-4-5', 'claude-haiku-4-5'] },
      { adapterId: 'codex', availableModels: ['gpt-5', 'gpt-5.2-spark'] },
      { adapterId: 'antigravity', availableModels: ['gemini-4-pro', 'gemini-3-flash'] },
      { adapterId: 'pi', availableModels: ['qwen-max', 'qwen-fast'] },
    ]);

    assert.equal(
      resolveL1RouterModel({
        adapterId: 'claude-code',
        explicitL1Model: '   ',
        doctorReport: report,
      }),
      'claude-haiku-4-5',
    );
    assert.equal(
      resolveL1RouterModel({
        adapterId: 'claude-code',
        doctorReport: makeDoctorReport([{ adapterId: 'claude-code', availableModels: ['sonnet'] }]),
      }),
      'haiku',
    );

    assert.equal(
      resolveL1RouterModel({ adapterId: 'codex', doctorReport: report }),
      'gpt-5.2-spark',
    );
    assert.equal(
      resolveL1RouterModel({
        adapterId: 'codex',
        memberFallbackModel: 'o4-custom',
        doctorReport: makeDoctorReport([{ adapterId: 'codex', availableModels: ['gpt-5'] }]),
      }),
      'o4-custom',
    );
    assert.equal(
      resolveL1RouterModel({
        adapterId: 'codex',
        doctorReport: makeDoctorReport([{ adapterId: 'codex', availableModels: ['gpt-5'] }]),
      }),
      'gpt-5.1-codex-mini',
    );

    assert.equal(
      resolveL1RouterModel({ adapterId: 'antigravity', doctorReport: report }),
      'gemini-3-flash',
    );
    assert.equal(
      resolveL1RouterModel({
        adapterId: 'antigravity',
        memberFallbackModel: 'gemini-fallback',
        doctorReport: makeDoctorReport([{ adapterId: 'antigravity', availableModels: ['pro'] }]),
      }),
      'gemini-fallback',
    );

    assert.equal(resolveL1RouterModel({ adapterId: 'pi', doctorReport: report }), 'qwen-fast');
    assert.equal(
      resolveL1RouterModel({
        adapterId: 'opencode',
        memberFallbackModel: 'oc-default',
        doctorReport: report,
      }),
      'oc-default',
    );
  });

  it('parses JSON objects from raw text, markdown fences, and prose with escaped strings', () => {
    assert.equal(parseJsonObjectFromText('   '), null);
    assert.equal(parseJsonObjectFromText('null'), null);
    assert.equal(parseJsonObjectFromText('[1, 2, 3]'), null);
    assert.equal(parseJsonObjectFromText('"plain"'), null);
    assert.deepEqual(parseJsonObjectFromText('  {"target":"ag_1"}  '), { target: 'ag_1' });

    const fenced = [
      'Commentary {"ignored": true}:',
      '```json',
      '   ',
      '```',
      '```json',
      'not valid json',
      '```',
      '```',
      '[1, 2]',
      '```',
      '```JSON{"target":"ag_2","confidence":"high"}```',
    ].join('\n');
    assert.deepEqual(parseJsonObjectFromText(fenced), { target: 'ag_2', confidence: 'high' });

    const fenceNoTag = '```   \n{"target":"ag_plain_fence"}\n```';
    assert.deepEqual(parseJsonObjectFromText(fenceNoTag), { target: 'ag_plain_fence' });

    const prose =
      'Prefix {broken} then {"":"empty_key","a":"\\\\","target":"ag_3","reason":"quoted \\"brace {ok}\\" and }close"} suffix';
    assert.deepEqual(parseJsonObjectFromText(prose), {
      '': 'empty_key',
      a: '\\',
      target: 'ag_3',
      reason: 'quoted "brace {ok}" and }close',
    });

    assert.equal(parseJsonObjectFromText('Unclosed {"target": "ag_1"'), null);
  });

  it('sanitizes high-confidence OpenMaus decisions for member and everyone targets', () => {
    const lead = normalizeRouterMember(makeAgent({ id: 'ag_lead' }));
    const fe = normalizeRouterMember(makeAgent({ id: 'ag_fe', displayName: 'Frontend' }));
    const members = [lead, fe];
    const enabledSet = new Set(['ag_lead', 'ag_fe']);

    assert.equal(sanitizeOpenMausDecision('invalid', members, enabledSet), null);
    assert.equal(
      sanitizeOpenMausDecision(
        JSON.stringify({ target: 'ag_fe', confidence: 'low', reason: 'unsure' }),
        members,
        enabledSet,
      ),
      null,
    );
    assert.equal(
      sanitizeOpenMausDecision(
        JSON.stringify({ target: 'ag_unknown', confidence: 'high', reason: 'ghost' }),
        members,
        enabledSet,
      ),
      null,
    );

    assert.deepEqual(
      sanitizeOpenMausDecision(
        JSON.stringify({ target: 'ag_fe', confidence: 'high', reason: '  UI question  ' }),
        members,
        enabledSet,
      ),
      {
        target: 'ag_fe',
        confidence: 'high',
        nextSpeakerIds: ['ag_fe'],
        reason: 'UI question',
        reasonCode: 'router_model',
        isLeadFallback: false,
      },
    );

    assert.deepEqual(
      sanitizeOpenMausDecision(
        JSON.stringify({ target: GROUP_ROUTE_EVERYONE, confidence: 'high', reason: '   ' }),
        members,
        enabledSet,
      ),
      {
        target: GROUP_ROUTE_EVERYONE,
        confidence: 'high',
        nextSpeakerIds: ['ag_lead', 'ag_fe'],
        reason: 'OpenMaus router selected target.',
        reasonCode: 'router_model',
        isLeadFallback: false,
      },
    );
  });

  it('extracts response content across direct, OpenAI, legacy text, and Anthropic L2 JSON payloads', () => {
    assert.equal(extractResponseContentFromL2Json(null), null);
    assert.equal(extractResponseContentFromL2Json(['x']), null);
    assert.equal(extractResponseContentFromL2Json('str'), null);
    assert.equal(extractResponseContentFromL2Json({ unrelated: true }), null);
    assert.equal(extractResponseContentFromL2Json({ target: 'ag_only' }), null);
    assert.equal(extractResponseContentFromL2Json({ confidence: 'high' }), null);
    assert.equal(extractResponseContentFromL2Json({ choices: [] }), null);
    assert.equal(extractResponseContentFromL2Json({ choices: [null] }), null);
    assert.equal(extractResponseContentFromL2Json({ choices: [{ message: null }] }), null);
    assert.equal(
      extractResponseContentFromL2Json({ choices: [{ message: { content: 123 } }] }),
      null,
    );
    assert.equal(extractResponseContentFromL2Json({ choices: [{ text: 123 }] }), null);
    assert.equal(extractResponseContentFromL2Json({ content: [null, { text: 123 }] }), null);

    const direct = { target: 'ag_1', confidence: 'high', reason: 'ok' };
    assert.equal(extractResponseContentFromL2Json(direct), JSON.stringify(direct));

    assert.equal(
      extractResponseContentFromL2Json({
        choices: [{ message: { content: '{"target":"ag_openai"}' } }],
      }),
      '{"target":"ag_openai"}',
    );
    assert.equal(
      extractResponseContentFromL2Json({
        choices: [{ text: '{"target":"ag_legacy"}' }],
      }),
      '{"target":"ag_legacy"}',
    );
    assert.equal(
      extractResponseContentFromL2Json({
        content: [{ type: 'thinking' }, { type: 'text', text: 'line-1' }, { text: 'line-2' }],
      }),
      'line-1\nline-2',
    );
    assert.equal(extractResponseContentFromL2Json({ content: [{ type: 'tool_use' }] }), null);
  });

  it('builds OpenMaus prompts with lead tag, roles, 12-message window, and 400-char snippet truncation', () => {
    const room = makeRoom({ title: 'Storage RFC' });
    const members = [
      normalizeRouterMember({
        agent: makeAgent({ id: 'ag_lead', displayName: 'Lead', specialtySummary: '  Systems  ' }),
        roleInRoom: 'Moderator',
      }),
      normalizeRouterMember({
        agent: makeAgent({ id: 'ag_sec', displayName: 'Sec', specialtySummary: '   ' }),
      }),
    ];

    const emptyPrompt = buildOpenMausPrompt(room, members, [], null);
    assert.ok(!emptyPrompt.startsWith('[scenario:'));
    assert.ok(
      emptyPrompt.startsWith(
        'You are the OpenMaus single-turn router for a multi-agent Group Chat. Select the best target to answer the user message.',
      ),
    );
    assert.ok(emptyPrompt.includes('Group Chat: "Storage RFC"'));
    assert.ok(emptyPrompt.includes(`Candidate targets: ag_lead, ag_sec, ${GROUP_ROUTE_EVERYONE}`));
    assert.ok(emptyPrompt.includes('Members (first member is the group Lead):'));
    assert.ok(
      emptyPrompt.includes('- ag_lead (Lead [Lead] | role: Moderator | specialty: Systems)'),
    );
    assert.ok(emptyPrompt.includes('- ag_sec (Sec)'));
    assert.ok(!emptyPrompt.includes('Sec [Lead]'));
    assert.ok(
      emptyPrompt.includes(
        `- ${GROUP_ROUTE_EVERYONE} (Select ONLY when the user explicitly asks the whole team / everyone for input)`,
      ),
    );
    assert.ok(emptyPrompt.includes('Recent messages:\n(empty)'));
    assert.ok(
      emptyPrompt.includes(
        `Respond with strict JSON only: {"target":"<memberId | ${GROUP_ROUTE_EVERYONE}>","confidence":"high" | "low","reason":"<brief reason>"}`,
      ),
    );

    const exact400 = 'x'.repeat(400);
    const over400 = 'y'.repeat(401);
    const fourteenMessages: Message[] = Array.from({ length: 10 }, (_, idx) =>
      makeMessage({ id: idx + 1, content: `older-${idx}` }),
    );
    fourteenMessages.push(
      makeMessage({ id: 11, senderType: 'agent', senderAgentId: 'ag_lead', content: exact400 }),
      makeMessage({ id: 12, senderType: 'agent', senderAgentId: 'ag_ghost', content: over400 }),
      makeMessage({ id: 13, senderType: 'agent', senderAgentId: null, content: 'anon-agent' }),
      makeMessage({ id: 14, senderType: 'system', content: 'sys-note' }),
    );

    const populated = buildOpenMausPrompt(
      room,
      members,
      fourteenMessages,
      '[scenario:group-route]',
    );
    assert.ok(populated.startsWith('[scenario:group-route]\n'));
    assert.ok(!populated.includes('older-0'));
    assert.ok(!populated.includes('older-1'));
    assert.ok(populated.includes('[User]: older-2'));
    assert.ok(populated.includes(`[Lead]: ${exact400}\n`));
    assert.ok(populated.includes(`[ag_ghost]: ${'y'.repeat(400)}...\n`));
    assert.ok(populated.includes('[Agent]: anon-agent'));
    assert.ok(populated.includes('[System]: sys-note'));
  });

  it('detects the most recent routing scenario marker from message history', () => {
    assert.equal(detectRoutingScenarioMarker([]), null);
    assert.equal(detectRoutingScenarioMarker([makeMessage({ content: 'normal chat' })]), null);
    assert.equal(
      detectRoutingScenarioMarker([
        makeMessage({ content: 'at zero [scenario:group-route]' }),
        makeMessage({ content: 'tail without marker' }),
      ]),
      '[scenario:group-route]',
    );
    assert.equal(
      detectRoutingScenarioMarker([
        makeMessage({ content: 'first [scenario:group-route]' }),
        makeMessage({ content: 'later [SCENARIO:stale-session] message' }),
        makeMessage({ content: 'tail without marker' }),
      ]),
      '[SCENARIO:stale-session]',
    );
  });
});
