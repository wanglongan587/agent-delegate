import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startWave2Daemon } from '../tests/e2e-wave2/harness/wave2-client.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(REPO_ROOT, '.scratch', 'shots3');
fs.mkdirSync(OUT, { recursive: true });

const PW_ENTRY = path.join(
  process.env.LOCALAPPDATA,
  'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs',
);
async function loadPlaywright() {
  const mod = await import(pathToFileURL(PW_ENTRY).href);
  return mod.default ?? mod;
}

const slowCmd = path.join(REPO_ROOT, '.scratch', 'slow-claude.cmd');
fs.writeFileSync(
  slowCmd,
  `@echo off\r\n"${process.execPath}" "${path.join(REPO_ROOT, '.scratch', 'slow-cli.mjs')}" %*\r\n`,
  'utf8',
);

const d = await startWave2Daemon({
  label: 'tour3',
  seedAuth: true,
  env: { AGENT_DELEGATE_CLAUDE_BIN: slowCmd },
});
console.log('daemon up', d.baseUrl);

const repo = d.createGitRepo({
  label: 'aurora3',
  files: {
    'README.md': '# Aurora Notes\n\n本地优先的笔记引擎。\n',
    'src/index.ts': "export { parse } from './engine/parser.js';\n",
    'src/engine/parser.ts':
      'export function parse(input: string): string[] {\n  return input.split("\\n").map((l) => l.trimEnd());\n}\n',
    'src/engine/render.ts':
      'export function render(lines: string[]): string {\n  return lines.join("\\n");\n}\n',
    'docs/ARCHITECTURE.md': '# 架构\n\n- parser 负责清洗\n- render 负责输出\n',
  },
});

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));

const shot = async (name) => {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  fs.writeFileSync(path.join(OUT, `${name}.txt`), await page.evaluate(() => document.body.innerText));
  console.log(`[shot] ${name}`);
};
const step = async (name, fn) => {
  try {
    await fn();
  } catch (err) {
    console.log(`[STEP FAILED] ${name}: ${err.message.split('\n')[0]}`);
    await page.screenshot({ path: path.join(OUT, `FAILED-${name}.png`) });
  }
};
const apiJson = async (method, p, body) => {
  const res = await d.api(method, p, body);
  if (res.status >= 400) {
    throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json ?? res.text).slice(0, 300)}`);
  }
  return res.json;
};

await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2000);

// import workspace
await page.getByRole('button', { name: /导入本地项目或目录/ }).first().click();
await page.waitForTimeout(400);
await page.locator('input.mono').first().fill(repo.repoDir);
await page.locator('button[type="submit"], .modal button.btn--primary').first().click();
await page.waitForTimeout(2000);

const ws = (await apiJson('GET', '/api/workspaces')).workspaces[0];
const roster = (await apiJson('GET', '/api/roster-agents')).agents;
const planner = roster.find((a) => a.id === 'preset_main_planner');
const codexWorker = (
  await apiJson('POST', '/api/roster-agents', { displayName: 'Codex 执行者', adapterId: 'codex', defaultTrustMode: 'strict' })
).agent;
const opencodeWorker = (
  await apiJson('POST', '/api/roster-agents', { displayName: 'OpenCode 执行者', adapterId: 'opencode' })
).agent;
const piWorker = (await apiJson('POST', '/api/roster-agents', { displayName: 'Pi 执行者', adapterId: 'pi' })).agent;

d.setScenario({
  'claude-code': {
    scenario: 'planner-mcp',
    proposePlan: {
      title: '渲染管线归一化重构',
      summary: '把行尾归一化收敛到 parser，并让 render 补齐末尾换行；三条并行子任务分别落地实现、测试与文档。',
      subtasks: [
        {
          id: 'st_parser',
          title: 'parser 归一化 CRLF 并移除 trimEnd',
          prompt: '[scenario:worktree-edit] [edit:src/engine/parser.ts] 归一化 CRLF，移除 trimEnd',
          assigneeRosterId: codexWorker.id,
          allowPaths: ['src/engine/parser.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
        {
          id: 'st_test',
          title: '补充 parser/render 回归用例',
          prompt: '[scenario:worktree-edit] [edit:src/engine/parser.test.ts] 新增 2 个回归用例',
          assigneeRosterId: opencodeWorker.id,
          allowPaths: ['src/engine/parser.test.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
        {
          id: 'st_docs',
          title: '同步 ARCHITECTURE.md 流程说明',
          prompt: '[scenario:worktree-edit] [edit:docs/ARCHITECTURE.md] 更新架构说明',
          assigneeRosterId: piWorker.id,
          allowPaths: ['docs/ARCHITECTURE.md'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ],
    },
  },
  default: { scenario: 'happy-tools', replyText: '已完成。' },
});

const plannerCh = (
  await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
    type: 'planner',
    title: '渲染管线重构',
    plannerAgentId: planner.id,
  })
).channel;

await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
await page.getByText('渲染管线重构', { exact: false }).first().click();
await page.waitForTimeout(800);

await step('streaming', async () => {
  const box = page.getByRole('textbox', { name: '消息输入框' });
  await box.click();
  await box.fill('把这次重构拆成可并行的子任务，出一份执行计划。');
  await box.press('Enter');
  await page.waitForTimeout(700);
  await shot('01-stream-a');
  await page.waitForTimeout(900);
  await shot('01-stream-b');
  await page.waitForTimeout(1200);
  await shot('01-stream-c');
  await page.waitForTimeout(6000);
  await shot('02-plan-card');
});

await step('plan-review-pane', async () => {
  const btn = page.getByRole('button', { name: /查看右侧审阅/ });
  if ((await btn.count()) > 0) {
    await btn.click();
    await page.waitForTimeout(1200);
    await shot('03-plan-review-pane');
  }
});

await step('approve', async () => {
  const btn = page.getByRole('button', { name: /批准执行计划/ });
  await btn.click();
  await page.waitForTimeout(2500);
  await shot('04-plan-approved');
  await page.waitForTimeout(4000);
  await shot('05-plan-running');
  await page.waitForTimeout(8000);
  await shot('06-plan-progress');
});

await step('subtask-detail', async () => {
  const row = page.locator('.subtask-row, [class*="delegation"] button, .delegation-item').first();
  if ((await row.count()) > 0) {
    await row.click();
    await page.waitForTimeout(1200);
    await shot('07-subtask-detail');
  } else {
    console.log('no subtask row');
  }
});

await step('diff', async () => {
  const btn = page.getByRole('button', { name: /查看变更|收起变更/ }).first();
  await btn.click();
  await page.waitForTimeout(1500);
  await shot('08-diff-pane');
  const fileRow = page.locator('[class*="diff-file"], .diff-file-header, button:has-text("parser.ts")').first();
  if ((await fileRow.count()) > 0) {
    await fileRow.click();
    await page.waitForTimeout(1000);
    await shot('09-diff-expanded');
  }
});

await step('group-debate', async () => {
  const members = [planner, roster.find((a) => a.id === 'preset_architect'), roster.find((a) => a.id === 'preset_code_reviewer')].map(
    (a) => ({ rosterAgentId: a.id }),
  );
  const gch = (
    await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
      type: 'group',
      title: '架构红蓝评审',
      members,
      mode: 'debate',
    })
  ).channel;
  d.setScenario({
    'claude-code': { scenario: 'rfc-debate-synthesize' },
    default: { scenario: 'rfc-debate-synthesize' },
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.getByText('架构红蓝评审', { exact: false }).first().click();
  await page.waitForTimeout(800);
  await apiJson('POST', `/api/channels/${gch.id}/messages`, {
    content: '我们要不要把 parser 的归一化挪到 render？请正反双方各给三条理由。',
  });
  await page.waitForTimeout(2500);
  await shot('10-group-a');
  await page.waitForTimeout(6000);
  await shot('11-group-b');
  await page.waitForTimeout(8000);
  await shot('12-group-c');
});

await step('permission', async () => {
  const ch = (
    await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
      type: 'planner',
      title: '权限审批演示',
      plannerAgentId: planner.id,
    })
  ).channel;
  d.setScenario({ 'claude-code': { scenario: 'permission-hang' }, default: { scenario: 'permission-hang' } });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.getByText('权限审批演示', { exact: false }).first().click();
  await page.waitForTimeout(600);
  await apiJson('POST', `/api/channels/${ch.id}/messages`, {
    content: '[scenario:permission-hang] 删除外部临时目录',
  });
  await page.waitForTimeout(5000);
  await shot('13-permission-card');
});

await step('rate-limit', async () => {
  d.setScenario({ 'claude-code': { scenario: 'rate-limit' }, default: { scenario: 'rate-limit' } });
  const box = page.getByRole('textbox', { name: '消息输入框' });
  await box.click();
  await box.fill('[scenario:rate-limit] 继续');
  await box.press('Enter');
  await page.waitForTimeout(4000);
  await shot('14-rate-limit');
});

await step('dark', async () => {
  const topRight = page.locator('header button, .topbar button').last();
  await topRight.click();
  await page.waitForTimeout(700);
  await shot('15-theme-1');
  await topRight.click();
  await page.waitForTimeout(700);
  await shot('16-theme-2');
  await topRight.click();
  await page.waitForTimeout(700);
  await shot('17-theme-3');
});

await browser.close();
await d.dispose();
console.log('done');
