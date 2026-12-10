import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startWave2Daemon } from '../tests/e2e-wave2/harness/wave2-client.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(REPO_ROOT, '.scratch', 'shots4');
fs.mkdirSync(OUT, { recursive: true });
const PW_ENTRY = path.join(
  process.env.LOCALAPPDATA,
  'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs',
);
const { chromium } = await import(pathToFileURL(PW_ENTRY).href);

const d = await startWave2Daemon({ label: 'planui', seedAuth: true });
const repo = d.createGitRepo({
  label: 'planui',
  files: { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' },
});
const apiJson = async (method, p, body) => {
  const res = await d.api(method, p, body);
  if (res.status >= 400) throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json).slice(0, 300)}`);
  return res.json;
};

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const apiLog = [];
page.on('response', async (res) => {
  const u = res.url();
  if (u.includes('/api/') && (u.includes('/diff') || u.includes('/plans'))) {
    let body = '';
    try {
      body = (await res.text()).slice(0, 300);
    } catch {}
    apiLog.push(`${res.status()} ${u.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')} :: ${body}`);
  }
});

await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2000);
await page.getByRole('button', { name: /导入本地项目或目录/ }).first().click();
await page.waitForTimeout(400);
await page.locator('input.mono').first().fill(repo.repoDir);
await page.locator('button[type="submit"], .modal button.btn--primary').first().click();
await page.waitForTimeout(2000);

const ws = (await apiJson('GET', '/api/workspaces')).workspaces[0];
const roster = (await apiJson('GET', '/api/roster-agents')).agents;
const planner = roster.find((a) => a.id === 'preset_main_planner');
const codexWorker = (await apiJson('POST', '/api/roster-agents', { displayName: 'Codex 执行者', adapterId: 'codex' })).agent;

d.setScenario({
  'claude-code': {
    scenario: 'planner-mcp',
    proposePlan: {
      title: '归一化重构',
      summary: '把行尾归一化收敛到 parser。',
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

const ch = (
  await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
    type: 'planner',
    title: '归一化重构',
    plannerAgentId: planner.id,
  })
).channel;

await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
await page.getByText('归一化重构', { exact: false }).first().click();
await page.waitForTimeout(800);
await apiJson('POST', `/api/channels/${ch.id}/messages`, { content: '出一份执行计划' });
await page.waitForTimeout(4000);
await page.screenshot({ path: path.join(OUT, '01-plan-card.png') });

await page.getByRole('button', { name: /批准执行计划/ }).click();
await page.waitForTimeout(9000);
await page.screenshot({ path: path.join(OUT, '02-after-approve.png') });

const plan = (await apiJson('GET', `/api/workspaces/${ws.id}/plans`)).plans[0];
console.log('plan status', plan.status);
const apiPlanDiff = await d.api('GET', `/api/plans/${plan.id}/diff`);
console.log('API plan diff files:', JSON.stringify(apiPlanDiff.json?.files?.map((f) => `${f.path} +${f.additions} -${f.deletions}`)));

// click 前往代码变更 if present
const go = page.getByRole('button', { name: /前往代码变更/ });
if ((await go.count()) > 0) {
  await go.click();
  await page.waitForTimeout(2500);
}
await page.screenshot({ path: path.join(OUT, '03-review-pane.png') });
const paneText = await page.evaluate(() => document.body.innerText);
fs.writeFileSync(path.join(OUT, '03-review-pane.txt'), paneText);

// try switching scope select
const selects = page.locator('select');
const n = await selects.count();
console.log('selects:', n);
for (let i = 0; i < n; i += 1) {
  const opts = await selects.nth(i).locator('option').allTextContents();
  console.log(`select[${i}] options:`, opts.join(' | '), 'value=', await selects.nth(i).inputValue());
  if (opts.some((o) => o.includes('全部变更'))) {
    await selects.nth(i).selectOption({ label: '全部变更' });
    await page.waitForTimeout(2500);
    await page.screenshot({ path: path.join(OUT, '04-scope-all-plan.png') });
    fs.writeFileSync(path.join(OUT, '04-scope-all-plan.txt'), await page.evaluate(() => document.body.innerText));
  }
}

console.log('--- API log ---');
for (const line of apiLog) console.log(line);

await browser.close();
await d.dispose();
