// M0 视觉走查截图（只增不改：输出到 evidence/m0-visual）
// 状态：计划待验收 diff / 系统日志停靠 / 无计划空态；明暗主题 × 四档视口。
import fs from 'node:fs';
import path from 'node:path';
import { startWave2Daemon } from '../tests/e2e-wave2/harness/wave2-client.mjs';
import { launchChromium } from '../tests/e2e-wave2/harness/browser.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/m0-visual');
fs.mkdirSync(OUT, { recursive: true });

const d = await startWave2Daemon({ label: 'm0visual', seedAuth: true });
const repo = d.createGitRepo({
  label: 'm0visual',
  files: { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' },
});
const apiJson = async (method, p, body) => {
  const res = await d.api(method, p, body);
  if (res.status >= 400) throw new Error(`${method} ${p} -> ${res.status}`);
  return res.json;
};
const browser = await launchChromium();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
await page.getByRole('button', { name: /导入本地项目或目录/ }).first().click();
await page.locator('input.mono').first().fill(repo.repoDir);
await page.locator('button[type="submit"], .modal button.btn--primary').first().click();
await page.waitForTimeout(1500);
const ws = (await apiJson('GET', '/api/workspaces')).workspaces[0];
const planner = (await apiJson('GET', '/api/roster-agents')).agents.find((a) => a.id === 'preset_main_planner');
const codexWorker = (await apiJson('POST', '/api/roster-agents', { displayName: 'Codex 执行者', adapterId: 'codex' })).agent;
d.setScenario({
  'claude-code': {
    scenario: 'planner-mcp',
    proposePlan: {
      title: '归一化重构',
      summary: '把行尾归一化收敛到 parser。',
      subtasks: [{
        id: 'st_a', title: '改 a.ts',
        prompt: '[scenario:worktree-edit] [edit:src/a.ts] 改 a',
        assigneeRosterId: codexWorker.id, allowPaths: ['src/a.ts'],
        verifyCommand: 'node -e "process.exit(0)"',
      }],
    },
  },
  default: { scenario: 'worktree-edit' },
});
const ch = (await apiJson('POST', `/api/workspaces/${ws.id}/channels`, { type: 'planner', title: '归一化重构', plannerAgentId: planner.id })).channel;
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2000);
await page.getByText('归一化重构', { exact: false }).first().click();
await page.waitForTimeout(500);
await apiJson('POST', `/api/channels/${ch.id}/messages`, { content: '出一份执行计划' });
await page.getByRole('button', { name: /批准执行计划/ }).waitFor({ timeout: 30_000 });
await page.getByRole('button', { name: /批准执行计划/ }).click();
let plan = null;
const deadline = Date.now() + 90_000;
while (Date.now() < deadline) {
  plan = (await apiJson('GET', `/api/workspaces/${ws.id}/plans`)).plans.find((p) => p.plannerChannelId === ch.id) ?? null;
  if (plan?.status === 'ready_to_merge') break;
  await page.waitForTimeout(1000);
}
if (plan?.status !== 'ready_to_merge') throw new Error('plan not ready: ' + plan?.status);
await page.getByRole('button', { name: /前往代码变更/ }).first().click();
await page.locator('#diff-pane .diff-file-block').first().waitFor({ timeout: 15_000 });
await page.waitForTimeout(800);

async function shot(name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
}
async function setTheme(mode) {
  // cycle: system -> light -> dark -> system
  for (let i = 0; i < 3; i += 1) {
    const cur = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    if (cur === mode) return;
    await page.locator('#btn-toggle-theme').click();
    await page.waitForTimeout(200);
  }
}

await setTheme('light');
await shot('ready-1440-light');
await page.locator('#btn-toggle-system-log').click();
await page.locator('#system-log-dock').waitFor({ state: 'visible' });
await page.waitForTimeout(300);
await shot('dock-1440-light');
await setTheme('dark');
await shot('dock-1440-dark');
await page.locator('#system-log-dock button[aria-label="关闭系统日志"]').click();
await shot('ready-1440-dark');
for (const width of [900, 1280, 1920]) {
  await page.setViewportSize({ width, height: 900 });
  await page.waitForTimeout(500);
  await shot(`ready-${width}-dark`);
}
await page.setViewportSize({ width: 1440, height: 900 });
await setTheme('light');

// 无计划线程空态
const ch2 = (await apiJson('POST', `/api/workspaces/${ws.id}/channels`, { type: 'planner', title: '无计划线程', plannerAgentId: planner.id })).channel;
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2000);
await page.getByText('无计划线程', { exact: false }).first().click();
await page.waitForTimeout(500);
await page.locator('#btn-toggle-workbench').click();
await page.waitForTimeout(800);
const row = page.locator('#diff-pane button', { hasText: '所有更改' }).first();
if ((await row.count()) > 0) { await row.click(); await page.waitForTimeout(800); }
await shot('noplan-1440-light');
await setTheme('dark');
await shot('noplan-1440-dark');

console.log('errors:', JSON.stringify(errors));
fs.writeFileSync(path.join(OUT, 'console-errors.json'), JSON.stringify(errors, null, 2));
await browser.close();
await d.dispose();
console.log('visual shots done:', OUT);