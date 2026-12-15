// Isolated workflow checks. No real project state is written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, basename, resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

test('1F refuses missing evidence, unrelated changes, lost coverage and failed builds; 1B-2 is still required', t => {
  const tmp = resolve(tmpdir());
  const cwd = mkdtempSync(join(tmp, 'ui-focus-check-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('GIT_')));
  t.after(()=>{
    assert.equal(dirname(cwd), tmp);
    assert.ok(basename(cwd).startsWith('ui-focus-check-'));
    rmSync(cwd,{recursive:true,force:true});
  });
  const put = (p,content) => {
    mkdirSync(dirname(join(cwd,p)),{recursive:true});
    writeFileSync(join(cwd,p),content);
  };
  const git = (...args) => execFileSync('git',args,{cwd,env,encoding:'utf8'}).trimEnd();
  git('init','-q');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false',
    '-c','core.hooksPath=disabled-hooks','commit','--allow-empty','-qm','isolated test');
  const state='docs/design/execution/STATE.json';
  const review='docs/design/execution/REVIEW.md';
  const impl='packages/web/src/client/components/ui/Popover.tsx';
  const other='packages/web/src/client/App.tsx';
  const spec='packages/web/src/step1-primitives.test.tsx';
  const runner='scripts/run-pnpm-command.mjs';
  const proof='docs/design/evidence/ui-1f/';
  const helper=fileURLToPath(new URL('focus-repair.mjs',import.meta.url));
  const parent=fileURLToPath(new URL('../../../scripts/ui-flow.mjs',import.meta.url));
  const call=(expected,script=helper,args=['pass'])=>{
    const r=spawnSync(process.execPath,[script,...args],{cwd,env,encoding:'utf8'});
    assert.equal(r.status,expected,r.stdout+r.stderr);
    return r.stderr;
  };
  const hash=p=>createHash('sha256').update(readFileSync(join(cwd,p))).digest('hex');
  put(review,'SCOPE A 1F A-01 A-02');
  put(spec,readFileSync(new URL('../../../'+spec,import.meta.url)));
  put(impl,'original');
  put(other,'business');
  put(runner,"if(process.env.BROKEN)process.exit(1);console.log('✔ [A-01 test]\\n'.repeat(+process.env.CASES)+'ℹ pass 256\\nℹ skipped 0\\nℹ fail 0\\nℹ cancelled 0')");
  put(state,JSON.stringify({head:git('rev-parse','HEAD'),phase:'develop',batch:'A',revision:9,
    queue:['1B-2','1C','2A-0'],history:[{event:'1B-2 block 共享层焦点修正'}],
    proofs:{},failures:{},decisions:[],base:{[runner]:hash(runner),[impl]:hash(impl),[other]:hash(other)}}));
  const original=hash(state);
  put(impl,'fixed');
  call(1);
  put(proof+'REPORT.md','GATE: PASS\nPROOF: focused.png\nPROOF: keys.json');
  put(proof+'focused.png','fixture');
  put(proof+'keys.json','{}');
  env.CASES='10';
  put(other,'unexpected');
  assert.match(call(1),/不在本轮范围/);
  put(other,'business');
  env.BROKEN='1';
  call(1);
  delete env.BROKEN;
  env.CASES='9';
  assert.match(call(1),/未确认/);
  assert.equal(hash(state),original);
  env.CASES='10';
  call(0);
  const result=JSON.parse(readFileSync(join(cwd,state),'utf8'));
  assert.equal(result.base[impl],hash(impl));
  assert.equal(result.base[spec],undefined);
  assert.equal(result.queue[0],'1B-2');
  assert.equal(result.phase,'develop');
  call(1);
  call(1,parent,['pass','1B-2']);
  put('docs/design/evidence/ui-1b-2/REPORT.md','GATE: PASS\nPROOF: shot.png');
  put('docs/design/evidence/ui-1b-2/shot.png','fixture');
  call(0,parent,['pass','1B-2']);
  assert.equal(JSON.parse(readFileSync(join(cwd,state),'utf8')).queue[0],'1C');
});
