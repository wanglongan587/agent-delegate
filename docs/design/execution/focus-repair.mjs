// A-01/A-02: dedicated 1F subtask of 1B-2. Does not pass the parent task.
// Only advance the four shared source fingerprints after the 1F checks succeed.
// 1B-2 still owns its original delta, report, full Web gate and queue transition.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowed } from '../../../scripts/ui-flow.mjs';

const root = 'docs/design/execution/';
const statePath = root + 'STATE.json';
const proofDir = 'docs/design/evidence/ui-1f/';
const files = ['dialog-a11y.ts','CommandDialog.tsx','Popover.tsx','PillSelect.tsx']
  .map(n => 'packages/web/src/client/components/ui/' + n);
const test = 'packages/web/src/step1-primitives.test.tsx';
const sha = p => createHash('sha256').update(readFileSync(p)).digest('hex');
const git = (...args) => execFileSync('git',args,{encoding:'utf8'}).trimEnd();
const requireOk = (ok,msg) => { if (!ok) throw new Error(msg); };
const read = p => readFileSync(p,'utf8');
const stamp = () => new Date().toISOString();

export function inspect(s) {
  requireOk(s.batch === 'A' && s.queue[0] === '1B-2' && ['blocked','develop'].includes(s.phase)
    && s.head === git('rev-parse','HEAD') && !s.proofs['1F'], '1F 不适用于当前状态');
  requireOk(s.history.some(h => h.event.startsWith('1B-2 block 共享层焦点修正'))
    && read(root+'REVIEW.md').includes('SCOPE A 1F A-01 A-02'), '缺少本次阻塞和审核范围记录');
  requireOk(sha(test) === '7a8d3c68824aba7d4e6042873208957603c54b950b56297bc78b9a4b1cb8a584',
    '保留已复现的 19 项测试原文，额外测试请单独建文件');
  const paths = new Set([...Object.keys(s.base), ...git('diff','--name-only','-z','HEAD').split('\0'),
    ...git('ls-files','--others','--exclude-standard','-z').split('\0')]);
  const delta = {};
  for (const p of [...paths].sort()) {
    if (!p || [root,'docs/design/evidence/', '.scratch/'].some(x => p.startsWith(x))) continue;
    const hash = existsSync(p) ? sha(p) : null;
    if (hash === s.base[p]) continue;
    requireOk(hash && (files.includes(p) || allowed('1B-2',p)), '不在本轮范围内 ' + p);
    delta[p] = hash;
  }
  return delta;
}

function evidence() {
  const report = read(proofDir+'REPORT.md');
  requireOk(/^GATE: PASS\s*$/m.test(report), '需先完成 1F 自验和报告');
  const refs = [...report.matchAll(/^PROOF: ([\w./-]+)\r?$/gm)].map(m=>m[1]);
  requireOk(refs.some(p=>p.endsWith('.png')) && refs.some(p=>p.endsWith('.json')), '需浏览器截图及焦点轨迹 JSON');
  const proofs = {};
  for (const name of ['REPORT.md',...refs]) {
    const p = proofDir+name;
    requireOk(!name.split('/').includes('..') && readFileSync(p).length, '无效证据 '+name);
    if (name.endsWith('.json')) JSON.parse(read(p));
    proofs[p] = sha(p);
  }
  return proofs;
}

export function gate(cmd) {
  const stateHash = sha(statePath);
  const s = JSON.parse(read(statePath));
  const delta = inspect(s);
  const changed = files.filter(p => p in delta);
  if (cmd === 'status') {
    console.log('1F · 仅限 A-01/A-02 · 共享改动 ' + changed.length + '/4\n' + files.join('\n'));
    return;
  }
  requireOk(cmd === 'pass' && s.phase === 'develop' && changed.length, '需先恢复开发并修复共享实现');
  const proofs = evidence();
  const checks = [];
  for (const args of [['run','typecheck'],['test']]) {
    const out = execFileSync(process.execPath,['scripts/run-pnpm-command.mjs','--filter','@agent-delegate/web',...args],
      {encoding:'utf8',maxBuffer:16*1024*1024});
    checks.push('pnpm --filter @agent-delegate/web '+args.join(' ')+' OK');
    if (args[0] === 'test') {
      const lines = out.split(/\r?\n/);
      requireOk(lines.filter(l=>/✔ \[A-0[12] /.test(l)).length >= 10
        && Number(out.match(/ℹ pass (\d+)/)?.[1]) >= 256 && /ℹ skipped 0\b/.test(out)
        && /ℹ fail 0\b/.test(out) && /ℹ cancelled 0\b/.test(out), '未确认 10 项焦点回归和全套测试通过');
      checks.push(...lines.filter(l=>l.startsWith('ℹ ')));
    }
  }
  requireOk(sha(statePath) === stateHash && JSON.stringify(delta) === JSON.stringify(inspect(s))
    && JSON.stringify(proofs) === JSON.stringify(evidence()), '检查期间文件变化，重新核对');
  const before = Object.fromEntries(changed.map(p => [p,s.base[p]]));
  const after = Object.fromEntries(changed.map(p => [p,delta[p]]));
  s.history.push({time:stamp(),event:'1F 独立自验通过，待 1B-2 原门禁和 Codex 复审',files:changed,before,after,checks});
  Object.assign(s.base,after);
  s.proofs['1F'] = proofs;
  s.revision++;
  s.updated = stamp();
  s.note = '1F 已单独验证，继续 1B-2 原交付，不得跳过父任务。';
  const tmp = statePath + '.' + process.pid + '.tmp';
  writeFileSync(tmp,JSON.stringify(s,null,2)+'\n',{flag:'wx'});
  renameSync(tmp,statePath);
  console.log(checks.join('\n'),s.note);
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] ?? 'status';
  const lock = statePath+'.lock';
  try {
    if (cmd === 'pass') writeFileSync(lock,String(process.pid),{flag:'wx'});
    try { gate(cmd); } finally { if (cmd === 'pass') unlinkSync(lock); }
  } catch (err) { console.error(err.message.slice(-2000)); process.exitCode=1; }
}
