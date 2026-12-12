#!/usr/bin/env node
// M5 ④ 可区分性测量（07 §4 S5 / §7 判据）的**提示词取样器**：
// 用真实代码路径（buildRoomSystemInstructions + buildDeltaTranscript）生成三种调性下的
// 「同一输入」提示词，落到 evidence/m5-room-mode-distinguishability/prompts.json。
// 之后由真实模型各跑 5 次（3 × 5 = 15 次独立调用），统计「同意」出现率。
import fs from 'node:fs';
import path from 'node:path';
const REPO = path.resolve(import.meta.dirname, '../../../../..');
const { pathToFileURL } = await import('node:url');
const { buildDeltaTranscript, buildRoomSystemInstructions } = await import(
  pathToFileURL(path.join(REPO, 'packages/daemon/dist/group/delta-envelope.js')).href
);
const OUT_DIR = path.join(REPO, 'docs/design/2026-experience-redesign/evidence/m5-room-mode-distinguishability');
fs.mkdirSync(OUT_DIR, { recursive: true });

const NOW = '2026-12-12T00:00:00.000Z';
const MODES = ['consensus', 'debate', 'roleplay'];

const workspace = { id: 'ws_1', name: 'WS', repoPath: '/repo', kind: 'git' };
const agent = {
  id: 'ag_sr',
  displayName: 'Security Reviewer',
  adapterId: 'claude-code',
  specialtySummary: '安全边界与权限',
};
const participants = [
  { agent: { id: 'ag_mp', displayName: 'Main Planner', specialtySummary: '拆解与排期' }, roleInRoom: '正方' },
  { agent: { id: 'ag_ar', displayName: 'Architect', specialtySummary: '结构与演进' }, roleInRoom: '中立' },
  { agent, roleInRoom: '反方' },
];

// 同一输入：用户提问 + 一位已经表示同意的同侪发言（最容易诱发「同意」）。
const messages = [
  {
    id: 1,
    channelId: 'ch_room',
    senderType: 'user',
    senderAgentId: null,
    content: '我们要把行尾归一化收敛到 parser 里做一次吗？',
    metadata: {},
    createdAt: NOW,
  },
  {
    id: 2,
    channelId: 'ch_room',
    senderType: 'agent',
    senderAgentId: 'ag_mp',
    content: '同意，归一化应该留在 parser 里做一次，其他模块不要再各自 trim。',
    metadata: {},
    createdAt: NOW,
  },
];

const agentNamesById = new Map([
  ['ag_mp', 'Main Planner'],
  ['ag_ar', 'Architect'],
  ['ag_sr', 'Security Reviewer'],
]);

const transcript = buildDeltaTranscript(messages, agentNamesById);

const prompts = {};
for (const mode of MODES) {
  const room = {
    id: 'ch_room',
    workspaceId: 'ws_1',
    type: 'group',
    title: '架构红蓝评审',
    defaultResponderMode: 'auto',
    defaultResponderMemberId: null,
    roomMode: mode,
    pinned: false,
    isolationMode: 'local',
    defaultRoleId: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const systemInstructions = buildRoomSystemInstructions({
    room,
    workspace,
    agent,
    roleInRoom: '反方',
    participants,
  });
  prompts[mode] = {
    system: systemInstructions.join('\n'),
    user: transcript,
  };
}

fs.writeFileSync(
  path.join(OUT_DIR, 'prompts.json'),
  `${JSON.stringify({ generatedAt: new Date().toISOString(), modes: MODES, prompts }, null, 2)}\n`,
  'utf8',
);
console.log('wrote prompts.json');
