const fs = require('fs'), path = require('path'), crypto = require('crypto');
const dir='docs/design/evidence/ui-obs-t6';
const report=fs.readFileSync(`${dir}/REPORT.md`,'utf8');
const proof=[...report.matchAll(/^PROOF:\s*(.+?)\s*$/gm)].map(x=>x[1]);
console.log('proof',proof.length,'missing',JSON.stringify(proof.filter(x=>!fs.existsSync(path.join(dir,x)))),'empty',JSON.stringify(proof.filter(x=>fs.existsSync(path.join(dir,x))&&fs.statSync(path.join(dir,x)).isFile()&&!fs.statSync(path.join(dir,x)).size)));
const a=fs.readFileSync(`${dir}/o4-protected-evidence-sha256-before.txt`,'utf8'), b=fs.readFileSync(`${dir}/o4-protected-evidence-sha256-after.txt`,'utf8');
console.log('protected manifests equal',a===b,'diff bytes',fs.statSync(`${dir}/o4-protected-evidence-sha256.diff`).size);
const j=JSON.parse(fs.readFileSync(`${dir}/f11-ui-real-engines-result.json`,'utf8')); const log=fs.readFileSync(`${dir}/o4-f11-ui-real-engines.log`,'utf8');
for(const engine of ['claude-code','codex']) for(let n=1;n<=4;n++){let line=log.split(/\r?\n/).find(x=>x.startsWith(`${engine} Step ${n}: `)); let key=['step1_sendAndStream','step2_queueAndStopConfirm','step3_steer','step4_strictPermissionApproval'][n-1];console.log(engine,n,!!line && JSON.stringify(JSON.parse(line.slice(line.indexOf('{'))))===JSON.stringify(j.engines[engine][key]));}
console.log('meta',j.meta.timestamp,'errors',JSON.stringify(j.errors),'exit0',log.includes('EXIT=0'));
for(const sub of ['r1','r2-quota-blocked','r3-prebinding']){let x=JSON.parse(fs.readFileSync(`${dir}/${sub}/f11-ui-real-engines-result.json`,'utf8'));console.log('archive',sub,'errors',x.errors.length,'claude4',x.engines['claude-code']?.step4_strictPermissionApproval?.permCardAppeared,'codex4',x.engines.codex?.step4_strictPermissionApproval?.permCardAppeared)}
let failures=0,total=0;for(const l of a.split(/\r?\n/)){let m=l.match(/^([A-Fa-f0-9]{64})\s+[* ]?(.+)$/);if(!m)continue;total++;let f=m[2].trim();if(!fs.existsSync(f)||crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').toLowerCase()!==m[1].toLowerCase())failures++;}console.log('protected current entries',total,'mismatches',failures);
