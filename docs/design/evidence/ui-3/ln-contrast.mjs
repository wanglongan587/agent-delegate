import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.cwd();
const { startWave2Daemon } = await import(pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs')));
const pwPath = path.join(process.env.LOCALAPPDATA, 'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
const playwright = (await import(pathToFileURL(pwPath))).default;
const daemon = await startWave2Daemon({ label: 'dbg-ln', seedAuth: true });
const browser = await playwright.chromium.launch();
const out = {};
try {
  const repo = daemon.createGitRepo({ name: 'dbg-ln' });
  repo.writeFile('src/x.ts', 'export const x = 1;\n'); repo.git(['add','.']); repo.git(['commit','-m','i']);
  repo.writeFile('src/x.ts', 'export const x = 2;\n');
  const ws = (await daemon.api('POST','/api/workspaces',{repoPath:repo.repoDir,name:'ln'})).json.workspace;
  const ag = (await daemon.api('POST','/api/roster-agents',{displayName:'执行者',adapterId:'claude-code'})).json.agent;
  const ch = (await daemon.api('POST',`/api/workspaces/${ws.id}/channels`,{type:'planner',title:'LN会话',plannerAgentId:ag.id})).json.channel;
  for (const theme of ['dark','light']) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('color-scheme', t), theme);
    await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil:'networkidle' });
    await page.locator('button.thread-item',{hasText:'LN会话'}).first().click();
    await page.waitForSelector('#btn-toggle-diff');
    await page.locator('#btn-toggle-diff').click();
    await page.waitForSelector('.diff-ln', { timeout: 15000 });
    out[theme] = await page.evaluate(() => {
      const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(',').map(s=>parseFloat(s.trim())); return { r:p[0],g:p[1],b:p[2],a:p.length>3?p[3]:1 }; };
      const comp = (f,b) => ({ r:f.r*f.a+b.r*(1-f.a), g:f.g*f.a+b.g*(1-f.a), b:f.b*f.a+b.b*(1-f.a) });
      const lum = ({r,g,b}) => { const f=v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4)}; return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b); };
      const ratio = (a,b) => { const l1=lum(a),l2=lum(b); return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); };
      const bgOf = (el) => { let n=el, chain=[]; while(n && n!==document.documentElement){ const c=parse(getComputedStyle(n).backgroundColor); if(c&&c.a>0)chain.push(c); n=n.parentElement; } let acc=parse(getComputedStyle(document.documentElement).backgroundColor)||{r:13,g:13,b:15}; for(let i=chain.length-1;i>=0;i--)acc=comp(chain[i],acc); return acc; };
      const measure = (sel) => [...document.querySelectorAll(sel)].slice(0,3).map(el=>{ const s=getComputedStyle(el); const fg=parse(s.color); if(!fg)return null; const bg=bgOf(el); return { sel, text:(el.textContent||'').trim().slice(0,16), fontSize:s.fontSize, ratio:Math.round(ratio(comp(fg,bg),bg)*10000)/10000 }; }).filter(Boolean);
      return { ln: measure('.diff-ln'), hunkHeader: measure('.diff-hunk-bar, .diff-hunk-head'), pathPrefix: measure('.diff-file-path-dir, .diff-path-dir'), muted: measure('.muted') };
    });
    await context.close();
  }
  fs.writeFileSync(path.join(root, 'docs/design/evidence/ui-3/ln-contrast-result.json'), JSON.stringify({ meta: { timestamp: new Date().toISOString(), method: 'computed-style WCAG composite; .diff-ln / hunk bar / muted' }, themes: out }, null, 2) + '\n');
  console.log(JSON.stringify(out, null, 2));
} finally { await browser.close(); await daemon.dispose(); }
