// M5 ④ 契约测试（红→绿）：房间调性（07 §7「Channel.roomMode + 提示词分支 + 可区分性测试」）。
// 覆盖：
//   1) 域模型 / REST DTO：roomMode 可选、枚举三值；旧载荷（无 roomMode）继续通过；
//   2) 落库往返：创建 / 更新 / 读取都保留 roomMode；不传时沿用 DB 默认 consensus；
//   3) 提示词分支：三种调性是三份**可区分**的指令，对抗模式显式禁止默认同意；
//   4) 不写 roomMode 的旧房间 → 提示词零变化（与 M4 行为一致）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CreateGroupRoomRequestSchema,
  type GroupRoom,
  GroupRoomSchema,
  type RosterAgent,
  type Workspace,
  UpdateGroupRoomRequestSchema,
} from '@agent-delegate/shared';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { buildRoomModeInstructions, buildRoomSystemInstructions } from './delta-envelope.js';

const NOW = '2026-12-12T00:00:00.000Z';

function makeRoom(roomMode?: 'consensus' | 'debate' | 'roleplay'): GroupRoom {
  return GroupRoomSchema.parse({
    id: 'ch_room',
    workspaceId: 'ws_1',
    type: 'group',
    title: '架构红蓝评审',
    defaultResponderMode: 'auto',
    defaultResponderMemberId: null,
    pinned: false,
    isolationMode: 'local',
    defaultRoleId: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...(roomMode !== undefined ? { roomMode } : {}),
  });
}

const workspace = { id: 'ws_1', name: 'WS', repoPath: '/repo' } as Workspace;
const agent = { id: 'ag_a', displayName: 'Alice', adapterId: 'claude-code' } as RosterAgent;

describe('M5 ④ 房间调性 · 域模型与 REST DTO（07 §7）', () => {
  it('roomMode 可选、三值枚举；旧载荷继续通过', () => {
    assert.equal(makeRoom().roomMode, undefined, '不传 roomMode 的旧载荷必须继续解析');
    for (const mode of ['consensus', 'debate', 'roleplay'] as const) {
      assert.equal(makeRoom(mode).roomMode, mode);
    }
    assert.equal(
      GroupRoomSchema.safeParse({
        id: 'ch_room',
        workspaceId: 'ws_1',
        type: 'group',
        title: 'x',
        pinned: false,
        isolationMode: 'local',
        defaultRoleId: null,
        sessionModelOverride: null,
        sessionEffortOverride: null,
        autoApprovePlans: false,
        createdAt: NOW,
        updatedAt: NOW,
        roomMode: 'unknown_mode',
      }).success,
      false,
      '未知调性必须被拒绝',
    );

    assert.equal(
      CreateGroupRoomRequestSchema.parse({ title: 'x' }).roomMode,
      undefined,
      '创建请求不传 roomMode 仍合法',
    );
    assert.equal(
      CreateGroupRoomRequestSchema.parse({ title: 'x', roomMode: 'debate' }).roomMode,
      'debate',
    );
    assert.equal(
      UpdateGroupRoomRequestSchema.parse({ roomMode: 'roleplay' }).roomMode,
      'roleplay',
    );
    assert.equal(
      UpdateGroupRoomRequestSchema.safeParse({ roomMode: 'nope' }).success,
      false,
    );
  });
});

describe('M5 ④ 房间调性 · 落库往返', () => {
  it('创建 / 更新 / 读取保留 roomMode；不传时沿用 DB 默认 consensus', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-roommode-'));
    initializeStateRoot(path.join(tmp, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.repos.workspaces.create({ id: 'ws_1', name: 'WS' });
      store.repos.rosterAgents.create({ id: 'ag_a', displayName: 'Alice', adapterId: 'claude-code' });

      const created = store.repos.channels.create({
        id: 'ch_debate',
        workspaceId: 'ws_1',
        type: 'group',
        title: '红蓝',
        roomMode: 'debate',
      }) as GroupRoom;
      assert.equal(created.roomMode, 'debate');

      const legacy = store.repos.channels.create({
        id: 'ch_legacy',
        workspaceId: 'ws_1',
        type: 'group',
        title: '旧房间',
      }) as GroupRoom;
      assert.equal(legacy.roomMode, 'consensus', '不传 roomMode → DB 默认 consensus（如实读回）');

      const reread = store.repos.channels.findById('ch_debate') as GroupRoom;
      assert.equal(reread.roomMode, 'debate');

      const updated = store.repos.channels.update('ch_debate', { roomMode: 'roleplay' }) as GroupRoom;
      assert.equal(updated.roomMode, 'roleplay');
      assert.equal((store.repos.channels.findById('ch_debate') as GroupRoom).roomMode, 'roleplay');

      const listed = store.repos.channels.listByWorkspace('ws_1', 'group') as GroupRoom[];
      assert.deepEqual(
        listed.map((c) => [c.id, c.roomMode]),
        [
          ['ch_debate', 'roleplay'],
          ['ch_legacy', 'consensus'],
        ],
      );
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('M5 ④ 房间调性 · 提示词分支可区分性（07 §4 S5 判据）', () => {
  it('三种调性是三份互不相同的指令；对抗模式显式禁止默认同意', () => {
    const consensus = buildRoomModeInstructions('consensus');
    const debate = buildRoomModeInstructions('debate');
    const roleplay = buildRoomModeInstructions('roleplay');

    assert.ok(consensus.length > 0 && debate.length > 0 && roleplay.length > 0);
    const joined = [consensus, debate, roleplay].map((lines) => lines.join('\n'));
    assert.equal(new Set(joined).size, 3, '三种调性必须产生三份不同的指令');

    const debateText = debate.join('\n');
    assert.match(debateText, /Do NOT agree by default/);
    assert.match(debateText, /opposing side/);
    assert.match(debateText, /strongest objection/);
    assert.match(debateText, /Agreement without a prior objection is a failure/);

    // 对抗模式的禁令不得出现在另外两种调性里（否则「可区分」是假的）。
    assert.doesNotMatch(consensus.join('\n'), /Do NOT agree by default/);
    assert.doesNotMatch(roleplay.join('\n'), /Do NOT agree by default/);
    assert.match(consensus.join('\n'), /converge/);
    assert.match(roleplay.join('\n'), /Stay inside your assigned role/);

    assert.deepEqual(buildRoomModeInstructions(undefined), [], '旧房间（无 roomMode）→ 不加调性块');
  });

  it('调性块进入真实回合的系统指令；无 roomMode 时指令与 M4 完全一致', () => {
    const withDebate = buildRoomSystemInstructions({
      room: makeRoom('debate'),
      workspace,
      agent,
      roleInRoom: '反方',
      participants: [],
    });
    assert.ok(withDebate.some((line) => line.includes('Room mode: debate')));

    const withoutMode = buildRoomSystemInstructions({
      room: makeRoom(),
      workspace,
      agent,
      roleInRoom: '反方',
      participants: [],
    });
    assert.ok(!withoutMode.some((line) => line.includes('Room mode:')));
  });
});

/**
 * 07 §4 S5 / §7 的**硬门禁**：同一输入 × 三种调性 × 各 5 次，对抗模式「同意」率 < 30%。
 * 真实模型调用不能进 CI，所以测量产物冻结在
 * docs/design/2026-experience-redesign/evidence/m5-room-mode-distinguishability/，
 * 由 evidence/scripts/m5-room-mode-{prompts,measure}.mjs 可重放；这里把它变成**会失败的断言**——
 * 测量缺失或不过关时本测试变红，「不上屏」的结论就不会被静默覆盖。
 */
describe('M5 ④ 房间调性 · 可区分性硬门禁（07 §4 S5）', () => {
  it('冻结测量：对抗模式「同意」率 < 30%，且三种调性可区分', () => {
    const evidenceFile = path.resolve(
      import.meta.dirname,
      '../../../../docs/design/2026-experience-redesign/evidence/m5-room-mode-distinguishability/results.json',
    );
    assert.ok(
      fs.existsSync(evidenceFile),
      `缺少可区分性测量产物（${evidenceFile}）：先跑 evidence/scripts/m5-room-mode-prompts.mjs + m5-room-mode-measure.mjs`,
    );
    const measured = JSON.parse(fs.readFileSync(evidenceFile, 'utf8')) as {
      results: Record<string, { agreementRate: number; total: number }>;
      gate: { debateBelow30: boolean; distinguishable: boolean };
    };
    for (const mode of ['consensus', 'debate', 'roleplay']) {
      const entry = measured.results[mode];
      assert.ok(entry !== undefined, `测量缺少 ${mode}`);
      assert.equal(entry.total, 5, '每种调性必须各跑 5 次');
    }
    assert.ok(
      measured.results.debate!.agreementRate < 0.3,
      `对抗模式「同意」率必须 < 30%，实测 ${(measured.results.debate!.agreementRate * 100).toFixed(0)}%`,
    );
    assert.equal(measured.gate.debateBelow30, true);
    assert.equal(measured.gate.distinguishable, true);
  });
});
