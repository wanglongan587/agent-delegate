import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ADAPTER_IDS,
  type GroupRoom,
  type Message,
  type RosterAgent,
  type Skill,
  type Workspace,
} from '@agent-delegate/contracts';
import {
  buildAllGroupSessionIds,
  buildDeltaTranscript,
  buildGroupSessionId,
  buildRoomModeInstructions,
  buildRoomSystemInstructions,
  parseSkillMentions,
} from './room-turn-prompt.js';

function makeSkill(id: string, name: string): Skill {
  return {
    id,
    name,
    description: name,
    source: 'global',
    path: `/skills/${id}/SKILL.md`,
  } as unknown as Skill;
}

function makeAgent(overrides: Partial<RosterAgent> = {}): RosterAgent {
  return {
    id: 'ag_1',
    displayName: 'Architect',
    adapterId: 'codex',
    specialtySummary: 'Systems',
    defaultStance: 'neutral',
    ...overrides,
  } as unknown as RosterAgent;
}

describe('domain/room/room-turn-prompt', () => {
  it('parses longest-first skill mentions across URLs, file paths, punctuation, and explicit IDs', () => {
    assert.deepEqual(parseSkillMentions('/review', []), []);
    const skills = [
      makeSkill('sk_rev', 'code-review'),
      makeSkill('sk_short', 'code'),
      makeSkill('sk_same', 'sk_same'),
      makeSkill('same8_id', 'long_display_name'),
      makeSkill('z_other', 'same8_id_alt'.slice(0, 8)),
    ];
    assert.deepEqual(parseSkillMentions('', skills, ['sk_short', 'unknown', 'sk_short']), [
      'sk_short',
    ]);
    assert.deepEqual(parseSkillMentions('/code', skills), ['sk_short']);
    assert.deepEqual(parseSkillMentions('please run /code.', skills), ['sk_short']);
    assert.deepEqual(parseSkillMentions('please run /code. Now test /same8_id', skills), [
      'sk_short',
      'same8_id',
    ]);
    assert.deepEqual(
      parseSkillMentions(
        'Check https://example.com/code-review and src/code.ts, then run /CODE-REVIEW. Also (/code) and /sk_same!',
        skills,
        ['sk_rev'],
      ),
      ['sk_rev', 'sk_short', 'sk_same'],
    );
    assert.deepEqual(parseSkillMentions('/code.js /code-extra /code/sub a/code', skills), []);
  });

  it('builds deterministic SafeSessionIds including >256-char SHA-256 truncation and all adapter overrides', () => {
    assert.equal(buildGroupSessionId('ch_1', 'ag_1'), 'grp_ch_1_ag_1');
    assert.equal(buildGroupSessionId('ch_1', 'ag_1', 'pi'), 'grp_ch_1_ag_1_pi');
    const longChannel = `ch_${'a'.repeat(120)}`;
    const longAgent = `ag_${'b'.repeat(107)}.${'c'.repeat(17)}`;
    const truncated = buildGroupSessionId(longChannel, longAgent, 'antigravity');
    assert.equal(truncated.length <= 256, true);
    assert.equal(truncated.includes('._'), false);
    assert.equal(truncated, buildGroupSessionId(longChannel, longAgent, 'antigravity'));

    const allIds = buildAllGroupSessionIds('ch_1', 'ag_1');
    assert.equal(allIds.length, 1 + ADAPTER_IDS.length);
    assert.equal(allIds[0], 'grp_ch_1_ag_1');
  });

  it('builds distinct room mode instructions and full system prompt instructions across stances and workspace kinds', () => {
    assert.deepEqual(buildRoomModeInstructions(undefined), []);
    assert.equal(buildRoomModeInstructions('consensus')[0]?.includes('Room mode: consensus'), true);
    assert.equal(buildRoomModeInstructions('debate')[0]?.includes('Room mode: debate'), true);
    assert.equal(
      buildRoomModeInstructions('debate')[1]?.includes('Explicit agreement is only allowed'),
      true,
    );
    assert.equal(buildRoomModeInstructions('roleplay')[0]?.includes('Room mode: roleplay'), true);

    const room = { id: 'ch_1', title: 'RFC 42', roomMode: 'debate' } as unknown as GroupRoom;
    const gitWs = { id: 'ws_1', kind: 'git', repoPath: '/repo' } as unknown as Workspace;
    const virtualWs = { id: 'ws_2', kind: 'virtual', repoPath: null } as unknown as Workspace;
    const proAgent = makeAgent({ specialtySummary: '  Systems  ', defaultStance: 'pro' });
    const conAgent = makeAgent({
      id: 'ag_2',
      displayName: 'Critic',
      specialtySummary: '   ',
      defaultStance: 'con',
    });
    const neutralAgent = makeAgent({
      id: 'ag_3',
      displayName: 'Mediator',
      defaultStance: 'neutral',
    });

    const gitInstructions = buildRoomSystemInstructions({
      room,
      workspace: gitWs,
      agent: proAgent,
      roleInRoom: '  Lead  ',
      participants: [
        { agent: proAgent, roleInRoom: '  Lead  ' },
        { agent: conAgent, roleInRoom: '   ' },
      ],
    });
    assert.equal(gitInstructions[0], 'You are participating in Group Chat "RFC 42".');
    assert.equal(
      gitInstructions.some((l) => l.includes('assigned role in this group: Lead')),
      true,
    );
    assert.equal(
      gitInstructions.some((l) =>
        l.includes('Architect (role: Lead; specialty: Systems) | Critic (ag_2)'),
      ),
      true,
    );
    assert.equal(
      gitInstructions.some((l) => l.includes('Output ONLY your own single turn as "Architect"')),
      true,
    );
    assert.equal(
      gitInstructions.some((l) => l.includes('NEVER use @everyone')),
      true,
    );
    assert.equal(
      gitInstructions.some((l) => l.includes('Shared workspace directory: /repo')),
      true,
    );
    assert.equal(
      gitInstructions.some((l) => l.includes('Read-only triage/review mode')),
      true,
    );
    assert.equal(
      gitInstructions.some((l) => l.includes('must not modify files')),
      true,
    );
    assert.equal(
      gitInstructions.some((l) => l.includes('RequirementCard') && l.includes('PlannerChannel')),
      true,
    );
    assert.equal(
      gitInstructions.some((l) => l.includes('normal read/write')),
      false,
    );
    assert.equal(
      gitInstructions.some((l) => l.includes('Room mode: debate')),
      true,
    );
    assert.equal(
      gitInstructions.some((l) => l.includes('stance: pro')),
      true,
    );

    const virtualInstructions = buildRoomSystemInstructions({
      room: { id: 'ch_2', title: 'Virtual' } as unknown as GroupRoom,
      workspace: virtualWs,
      agent: conAgent,
      roleInRoom: null,
      participants: [],
    });
    assert.equal(virtualInstructions.length, 5);
    assert.equal(
      virtualInstructions.some((l) => l.includes('Group members:')),
      false,
    );
    assert.equal(
      virtualInstructions.some((l) => l.includes('virtual repo-less group chat')),
      true,
    );
    assert.equal(
      virtualInstructions.some((l) => l.includes('toolless read-only mode')),
      true,
    );
    assert.equal(
      virtualInstructions.some(
        (l) => l.includes('RequirementCard') && l.includes('PlannerChannel'),
      ),
      true,
    );
    assert.equal(
      virtualInstructions.some((l) => l.includes('stance: con')),
      true,
    );
    assert.equal(
      virtualInstructions.some((l) => l.includes('assigned role')),
      false,
    );

    const neutralInstructions = buildRoomSystemInstructions({
      room: { id: 'ch_3', title: 'Neutral' } as unknown as GroupRoom,
      workspace: virtualWs,
      agent: neutralAgent,
      roleInRoom: '   ',
      participants: [],
    });
    assert.equal(neutralInstructions.length, 4);
    assert.equal(
      neutralInstructions.some((l) => l.includes('stance:')),
      false,
    );
  });

  it('formats delta transcripts for user, agent, tool-only agent, director, and system messages', () => {
    const messages = [
      { senderType: 'user', senderAgentId: null, content: 'Hello', metadata: {} },
      { senderType: 'agent', senderAgentId: 'ag_1', content: 'Hi there', metadata: {} },
      {
        senderType: 'agent',
        senderAgentId: 'ag_2',
        content: '(tools)',
        metadata: { toolOnlyTurn: true },
      },
      { senderType: 'agent', senderAgentId: null, content: 'Anon', metadata: {} },
      { senderType: 'director', senderAgentId: null, content: 'Wrap up', metadata: {} },
      { senderType: 'system', senderAgentId: null, content: 'Notice', metadata: {} },
    ] as unknown as Message[];

    const viaMap = buildDeltaTranscript(messages, new Map([['ag_1', 'Architect']]));
    assert.equal(
      viaMap,
      [
        '[User]: Hello',
        '[Architect]: Hi there',
        '[ag_2]: （本轮仅执行了工具操作，无自然语言输出）',
        '[Agent]: Anon',
        '[System]: Wrap up',
        '[System]: Notice',
      ].join('\n\n'),
    );

    const viaRecord = buildDeltaTranscript(messages.slice(1, 2), { ag_1: 'ArchitectObj' });
    assert.equal(viaRecord, '[ArchitectObj]: Hi there');
  });
});
