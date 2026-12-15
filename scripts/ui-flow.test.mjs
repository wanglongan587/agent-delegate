import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { dirname, join, basename, resolve } from 'node:path';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, appendFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { allowed, batches } from './ui-flow.mjs';

const script = fileURLToPath(new URL('./ui-flow.mjs', import.meta.url));
const execDir = 'docs/design/execution/';
const review = execDir + 'REVIEW.md';
const evidence = id => 'docs/design/evidence/ui-' + id.toLowerCase() + '/';

function fixture(t) {
  const tmp = resolve(tmpdir());
  const cwd = mkdtempSync(join(tmp, 'ui-flow-fixture-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  t.after(() => {
    assert.equal(dirname(cwd), tmp);
    assert.ok(basename(cwd).startsWith('ui-flow-fixture-'));
    rmSync(cwd, { recursive: true, force: true });
  });
  function put(p, value) {
    mkdirSync(dirname(join(cwd, p)), { recursive: true });
    writeFileSync(join(cwd,p),value);
  }
  const git = (...args) => execFileSync('git',args,{cwd,env,stdio:'pipe'});
  git('init','-q');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false',
    '-c','core.hooksPath=disabled-hooks','commit','--allow-empty','-qm','temporary fixture');
  put('scripts/run-pnpm-command.mjs', "process.exit(process.env.STUB_TEST_FAIL ? 1 : 0)");
  put('docs/design/ANTIGRAVITY-UI-STEPS.md', readFileSync(new URL('../docs/design/ANTIGRAVITY-UI-STEPS.md', import.meta.url)));
  put(review, 'pending\n');
  put(evidence('1B-1')+'REPORT.md', 'initial');
  put(evidence('1B-1')+'after-composer-overflow-menu-dark.png','fixture');
  put(evidence('1B-1')+'after-probe.json', JSON.stringify({ errors:[], meta:{sourceSha256Prefix12:{}} }));
  put('existing-dirty.txt','before');
  function run(args, fail=false) {
    const r=spawnSync(process.execPath,[script,...args.split(' ')],{cwd,env,encoding:'utf8'});
    assert.equal(r.status,fail?1:0,args+' '+r.stdout+r.stderr);
    return r.stdout+r.stderr;
  }
  function report(id, version=1) {
    const folder=evidence(id);
    const refs=Array.from({length:8},(_,i)=>i+'.png');
    for(const p of refs) put(folder+p,'test fixture');
    put(folder+'REPORT.md','version '+version+'\nGATE: PASS\n'+refs.map(p=>'PROOF: '+p).join('\n'));
  }
  run('init');
  return {run, env, put, report, decision: msg=>appendFileSync(join(cwd,review),msg+'\n'),
    state:()=>JSON.parse(readFileSync(join(cwd,execDir+'STATE.json'),'utf8'))};
}

test('resume, three batches, independent review, rework and final signoff', t=>{
  const {run,report,state,decision}=fixture(t);
  run('init',true);
  run('checkpoint 1B-2 resume-from-me');
  assert.match(run('task'),/resume-from-me/);
  run('pass 1C',true);
  run('approve A skip',true);
  for (const [batch,ids] of Object.entries(batches)) {
    for(const id of ids){
      if (id==='1B-1') continue;
      assert.ok(run('task').includes(id+' ·'));
      report(id);
      run('pass '+id);
    }
    assert.equal(state().phase,'review');
    run('accept '+batch,true);
    if(batch==='A'){
      decision('RETURN A 1B-2 1C');
      run('return A 1B-2 1C');
      run('pass 1B-2',true);
      for(const id of ['1B-2','1C']){report(id,2);run('pass '+id);}
    }
    decision('ACCEPT '+batch);
    if(batch==='C'){
      assert.match(run('task'),/3 · 独立验收/);
      run('accept C',true);
      report('3');
    }
    run('accept '+batch);
    run('approve '+batch,true);
    assert.equal(state().phase,'decision');
    if (batch==='B'){
      decision('RETURN B 2B-3');
      run('return B 2B-3');
      report('2B-3',2);
      run('pass 2B-3');
      decision('ACCEPT B');
      run('accept B');
    }
    run('approve '+batch+' explicit-user-decision');
  }
  assert.equal(state().phase,'complete');
  assert.equal(state().decisions.length,4);
  run('pass 1R',true);
});

test('missing evidence, scope drift, failed tests, retry budget and blocked repair', t=>{
  const {run,env,put,report,state,decision}=fixture(t);
  run('pass 1B-2',true);
  report('1B-2');
  put('existing-dirty.txt','unrelated change');
  assert.match(run('pass 1B-2',true),/existing-dirty/);
  put('existing-dirty.txt','before');
  put('packages/web/src/client/styles/tokens.css','allowed change');
  env.STUB_TEST_FAIL='1';
  run('pass 1B-2',true);
  delete env.STUB_TEST_FAIL;
  assert.equal(state().failures['1B-2'],1);
  for(let i=1;i<=2;i++) run('fail 1B-2 issue');
  assert.equal(state().phase,'blocked');
  run('pass 1B-2',true);
  run('resume 1B-2 resolved');
  run('pass 1B-2');
  run('block 1C previous-defect');
  decision('RETURN A 1B-2');
  run('return A 1B-2');
  assert.deepEqual(state().queue,['1B-2','1C','2A-0']);
  report('1B-2',2);
  run('pass 1B-2');
  report('1C');
  put('packages/web/src/client/styles/tokens.css','read-only drift');
  run('pass 1C',true);
});

test('check source boundaries and detect evidence edits after handoff', t=>{
  assert.equal(allowed('2B-1','packages/web/src/client/styles/tokens.css'),false);
  assert.equal(allowed('2C-1b','packages/daemon/src/example.ts'),false);
  assert.equal(allowed('1B-2','packages/web/src/client/components/stream/UnifiedComposer.tsx'),false);
  const {run,report,put,decision}=fixture(t);
  for (const id of ['1B-2','1C','2A-0']) { report(id);run('pass '+id); }
  decision('ACCEPT A');
  run('accept A');
  put(evidence('2A-0')+'0.png','altered');
  assert.match(run('approve A ok',true),/证据发生变化/);
});
