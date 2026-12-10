import fs from 'node:fs';
import path from 'node:path';
import { startWave2Daemon } from '../tests/e2e-wave2/harness/wave2-client.mjs';

const d = await startWave2Daemon({ label: 'plandiff', seedAuth: true });
const repo = d.createGitRepo({
  label: 'plandiff',
  files: {
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': 'export const b = 2;\n',
  },
});

const apiJson = async (method, p, body) => {
  const res = await d.api(method, p, body);
  if (res.status >= 400) throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json).slice(0, 300)}`);
  return res.json;
};

const ws = (await apiJson('POST', '/api/workspaces', { path: repo.repoDir, kind: 'git' })).workspace;
const roster = (await apiJson('GET', '/api/roster-agents')).agents;
const planner = roster.find((a) => a.id === 'preset_main_planner');
const codexWorker = (await apiJson('POST', '/api/roster-agents', { displayName: 'Codex W', adapterId: 'codex' })).agent;

d.setScenario({
  'claude-code': {
    scenario: 'planner-mcp',
    proposePlan: {
      title: 'Diff 验证计划',
      summary: '验证总 Diff',
      subtasks: [
        {
          id: 'st_a',
          title: '改 a.ts',
          prompt: '[scenario:worktree-edit] [edit:src/a.ts] 改 a',
          assigneeRosterId: codexWorker.id,
          allowPaths: ['src/a.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ],
    },
  },
  default: { scenario: 'worktree-edit' },
});

const ch = (await apiJson('POST', `/api/workspaces/${ws.id}/channels`, { type: 'planner', title: 'P', plannerAgentId: planner.id })).channel;
await apiJson('POST', `/api/channels/${ch.id}/messages`, { content: '出计划' });

const plan = await d.waitUntil(async () => {
  const res = await apiJson('GET', `/api/workspaces/${ws.id}/plans`);
  return res.plans.find((p) => p.status === 'awaiting_approval') ?? null;
}, { timeoutMs: 25000, message: 'plan proposed' });
console.log('plan', plan.id, plan.status);

await apiJson('POST', `/api/plans/${plan.id}/approve`, {});

const done = await d.waitUntil(async () => {
  const res = await apiJson('GET', `/api/plans/${plan.id}`);
  const p = res.plan ?? res;
  return ['ready_to_merge', 'merged', 'failed', 'cancelled'].includes(p.status) ? p : null;
}, { timeoutMs: 60000, message: 'plan terminal' });
console.log('final status', done.status);

const planDiff = await d.api('GET', `/api/plans/${plan.id}/diff`);
console.log('plan diff status', planDiff.status, JSON.stringify(planDiff.json).slice(0, 1200));
const wsDiff = await d.api('GET', `/api/workspaces/${ws.id}/diff`);
console.log('ws diff status', wsDiff.status, JSON.stringify(wsDiff.json).slice(0, 600));
const wts = await d.api('GET', `/api/workspaces/${ws.id}/worktrees`);
console.log('worktrees', JSON.stringify(wts.json).slice(0, 1500));

const detail = await apiJson('GET', `/api/plans/${plan.id}`);
const subtasks = detail.subtasks ?? [];
for (const st of subtasks) {
  const sd = await d.api('GET', `/api/subtasks/${st.id}/diff`);
  console.log('subtask', st.id, st.status, 'diff', sd.status, JSON.stringify(sd.json).slice(0, 400));
}

// inspect integration worktree on disk
const stateDir = d.stateDir;
const wtRoot = path.join(stateDir, 'worktrees');
const walk = (dir, depth = 0) => {
  if (depth > 3 || !fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    console.log(' '.repeat(depth * 2) + ent.name + (ent.isDirectory() ? '/' : ''));
    if (ent.isDirectory()) walk(path.join(dir, ent.name), depth + 1);
  }
};
console.log('--- worktrees tree ---');
walk(wtRoot);

await d.dispose();
