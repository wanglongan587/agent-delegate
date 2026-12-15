// Local file handoff only. No services, background processes or agent launches.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const batches = {
  A: ['1B-1', '1B-2', '1C', '2A-0'],
  B: ['2A-1', '2B-1', '2B-2', '2B-3'],
  C: ['2C-1a', '2C-1b', '2C-2', '1R'],
};
const requireThat = (ok, message) => { if (!ok) throw new Error(message); };
const sha = data => createHash('sha256').update(data).digest('hex');
const read = path => readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
const hashFile = path => sha(readFileSync(path));
const now = () => new Date().toISOString();
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const dir = 'docs/design/execution/';
const evidence = 'docs/design/evidence/';
const file = dir + 'STATE.json';
const review = dir + 'REVIEW.md';
const verdict = () => read(review).trimEnd().split(/\r?\n/).at(-1);
const steps = 'docs/design/ANTIGRAVITY-UI-STEPS.md';

function atomic(path, content) {
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, content, { flag: 'wx' });
  renameSync(tmp, path);
}

// Includes staged changes, deleted files and untracked primitives. Never stages or resets.
function snapshot() {
  const paths = new Set([
    ...git('diff', '--name-only', '-z', 'HEAD').split('\0'),
    ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'),
  ]);
  return Object.fromEntries([...paths].sort()
    .filter(p => p && ![dir, evidence, '.scratch/'].some(prefix => p.startsWith(prefix)))
    .map(p => [p, existsSync(p) ? hashFile(p) : 'deleted']));
}

export function allowed(id, path) {
  if (['1C', '2A-0'].includes(id)) return false;
  if (!path.startsWith('packages/web/src/')) return false;
  const p = path.slice('packages/web/src/'.length);
  if (id === '1B-1') return /^(step1-primitives\.test\.tsx|client\/(components\/ui\/(KitchenSinkPreview|ComposerShell)\.tsx|styles\/primitives\.css))$/.test(p);
  if (/\.test\.tsx?$/.test(p)) return true;
  if (id === '1B-2') return /^client\/(styles\/(tokens|primitives)\.css|components\/ui\/KitchenSinkPreview\.tsx)$/.test(p);
  if (id === '1R') return /^client\/(main\.tsx|components\/ui\/)/.test(p);
  if (/^client\/(components\/ui\/|styles\/(tokens|primitives)\.css|main\.tsx)/.test(p))
    return id === '2A-1' && p === 'client/components/ui/CommandPalette.tsx';
  if (/^client\/(App\.tsx$|(?:styles|stores|lib|hooks)\/)/.test(p)) return true;
  const area = p.match(/^client\/components\/([^/]+)\//)?.[1];
  const areas = {
    '2A-1': ['layout', 'command', 'modals', 'stream'],
    '2B-1': ['stream'],
    '2B-2': ['stream', 'room', 'layout'],
    '2B-3': ['inbox', 'stream', 'layout', 'command', 'firstrun'],
    '2C-1a': ['workbench', 'diff', 'review', 'layout', 'command', 'stream'],
    '2C-1b': ['workbench', 'diff', 'review', 'layout', 'command', 'stream', 'inbox'],
    '2C-2': ['settings', 'views', 'assets', 'room', 'modals', 'layout', 'command', 'stream'],
  };
  return areas[id]?.includes(area) ?? false;
}

function verifyWeb() {
  const summary = [];
  for (const args of [['run', 'typecheck'], ['test']]) {
    const r = spawnSync(process.execPath, ['scripts/run-pnpm-command.mjs', '--filter', '@agent-delegate/web', ...args],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    const log = (r.stdout || '') + '\n' + (r.stderr || '');
    console.log((r.stdout || '').trim().split('\n').slice(-9).join('\n'));
    if (r.status !== 0) throw new Error(String(r.error ?? log.slice(-3500)));
    summary.push('pnpm --filter @agent-delegate/web ' + args.join(' ') + ' OK');
    if (args[0] === 'test') summary.push(...r.stdout.split(/\r?\n/).filter(l => /^ℹ (tests|suites|pass|fail|skipped) /.test(l)));
  }
  return summary;
}

function summary(s) {
  const id = s.queue[0];
  const next = {
    develop: 'Antigravity 继续 ' + id,
    blocked: '查看阻塞记录，解决后由 Codex 恢复',
    review: 'Codex 独立审核并追加 REVIEW.md',
    decision: '等待用户明确决定，禁止直接开始下一批',
    complete: '三批验收结束，未授权提交或发布',
  };
  return '批次 ' + s.batch + ' · ' + s.phase + ' · ' + next[s.phase] +
    '\n待做 ' + (s.queue.join(' → ') || '无') + '\n' + s.note;
}

function save(s, note) {
  s.note = note;
  s.updated = now();
  s.revision++;
  atomic(file, JSON.stringify(s, null, 2) + '\n');
  // These two projections are recoverable from STATE.json.
  atomic(dir + 'CHECKPOINT.md', '# UI 工作断点\n\n' + summary(s).replaceAll('\n', '\n\n') +
    '\n\n修订 ' + s.revision + ' · ' + s.updated + '\n\n' +
    s.history.slice(-8).map(e => '- ' + e.time + ' ' + e.event).join('\n') + '\n');
  atomic(dir + 'DECISIONS.md', '# 人工决策记录\n\n' +
    (s.decisions.map(d => '- ' + d.time + ' · ' + d.batch + ' · ' + d.reason).join('\n') || '尚无人工放行。') + '\n');
  console.log(summary(s));
}

function getChanges(s) {
  const current = snapshot();
  const changed = [...new Set([...Object.keys(s.base), ...Object.keys(current)])]
    .filter(p => s.base[p] !== current[p]);
  return { current, changed };
}

function evidenceFor(id) {
  const root = evidence + 'ui-' + id.toLowerCase() + '/';
  const report = root + 'REPORT.md';
  const body = read(report);
  requireThat(/^GATE: PASS\s*$/m.test(body), '报告尚未声明 GATE: PASS');
  const refs = [...body.matchAll(/^PROOF: ([^\r\n]+)$/gm)].map(m => m[1].trim());
  requireThat(refs.length > 0, '缺少 PROOF 文件');
  for (const ref of refs) {
    requireThat(/^[\w.-]+(?:\/[\w.-]+)*$/.test(ref) && !ref.split('/').includes('..')
      && !/^(REPORT|CHECKPOINT)\.md$/i.test(ref) && readFileSync(root + ref).length, '无效证据 ' + ref);
  }
  if (id !== '1R') {
    const count = new Set(refs.filter(r => /\.(png|jpe?g|webp)$/i.test(r))).size;
    requireThat(count >= (id === '2A-0' ? 4 : id === '3' ? 8 : 1), '缺少实机截图或草图');
  }
  return Object.fromEntries([report, ...refs.map(r => root + r)].map(p => [p, hashFile(p)]));
}

function main([cmd = 'status', arg, ...args]) {
  const note = args.join(' ').trim();
  const head = git('rev-parse', 'HEAD').trim();
  if (cmd === 'init') {
    requireThat(!existsSync(file), '已有进度，不可覆盖');
    const proof = evidence + 'ui-1b-1/';
    const data = JSON.parse(read(proof + 'after-probe.json'));
    requireThat(!data.errors.length, '旧探针有错误');
    for (const [name, prefix] of Object.entries(data.meta.sourceSha256Prefix12)) {
      const sub = name.endsWith('.css') ? 'client/styles/' : name.includes('.test.') ? '' : 'client/components/ui/';
      requireThat(hashFile('packages/web/src/' + sub + name).startsWith(prefix.toLowerCase()), '探针过期 ' + name);
    }
    const imported = Object.fromEntries(['REPORT.md','after-probe.json','after-composer-overflow-menu-dark.png']
      .map(n => [proof + n, hashFile(proof + n)]));
    save({ revision: 0, head, batch: 'A', phase: 'develop', queue: batches.A.slice(1),
      failures: {}, base: snapshot(), proofs: { '1B-1': imported }, decisions: [],
      history: [{time: now(), event: '接续 1B-1 现有报告与较新探针，待 A 批独立审核'}] },
      '从 1B-2 开始。1B-1 校验依据见 BASELINE.md。');
    return;
  }
  const s = JSON.parse(read(file));
  const id = s.queue[0];
  if (cmd === 'status' || cmd === 'task') {
    console.log(summary(s));
    if (cmd === 'task') {
      const target = s.phase === 'develop' ? id : s.phase === 'review' && s.batch === 'C' ? '3' : null;
      if (target) {
        const task = read(steps).split(/^## /m).find(t => t.startsWith(target + ' ·'));
        requireThat(task, '缺少阶段任务 ' + target);
        console.log(task.split('<a id=')[0].trim());
      }
    }
    return;
  }
  requireThat(s.head === head, 'HEAD 变化，请先核对基线与已有成果，不要重置工作树');
  const event = msg => s.history.push({ time: now(), event: msg });
  const phase = (v, key) => requireThat(s.phase === v && arg === key, '阶段或状态不匹配，请运行 status');
  const checkProofs = () => {
    for (const files of Object.values(s.proofs))
      for (const [p, hash] of Object.entries(files))
        requireThat(hashFile(p) === hash, '证据发生变化，请核对 ' + p);
  };
  if (cmd === 'checkpoint' || cmd === 'fail' || cmd === 'block') {
    phase('develop', id);
    requireThat(note, '需说明断点或原因');
    if (cmd === 'fail') s.failures[id] = (s.failures[id] ?? 0) + 1;
    if (cmd === 'block' || s.failures[id] > 2) s.phase = 'blocked';
    event(id + ' ' + cmd + ' ' + note);
    save(s, note);
  } else if (cmd === 'resume') {
    phase('blocked', id);
    requireThat(note, '需说明解除原因');
    s.failures[id] = 0;
    s.phase = 'develop';
    event('恢复 ' + id + ' ' + note);
    save(s, note);
  } else if (cmd === 'pass') {
    phase('develop', id);
    const { current, changed } = getChanges(s);
    const outside = changed.filter(p => !allowed(id, p));
    requireThat(!outside.length, '范围外改动，先核查归属，禁止回退他人工作\n' + outside.join('\n'));
    const proofs = evidenceFor(id);
    if (s.proofs[id]) {
      const reportPath = Object.keys(proofs)[0];
      requireThat(s.proofs[id][reportPath] !== proofs[reportPath], '返工须更新交付报告');
    }
    let checks = [];
    if (!['1C','2A-0'].includes(id)) {
      try { checks = verifyWeb(); }
      catch (err) {
        main(['fail', id, 'Web 自动检查失败，已计入重试。请定位失败项，修复后重新 pass。']);
        throw err;
      }
    }
    requireThat(JSON.stringify(current) === JSON.stringify(snapshot()), '检查期间源码变化，需重新检查');
    requireThat(JSON.stringify(proofs) === JSON.stringify(evidenceFor(id)), '检查期间证据变化');
    s.base = current;
    s.proofs[id] = proofs;
    s.queue.shift();
    delete s.failures[id];
    event(id + ' 自测完成，改动 ' + changed.length + ' 个文件');
    s.history.at(-1).files = changed;
    s.history.at(-1).checks = checks;
    if (!s.queue.length) {
      s.phase = 'review';
      s.previousReview = hashFile(review);
    }
    save(s, s.phase === 'review' ? '批内任务已交付，等待 Codex 独立复核。' : '接续 ' + s.queue[0]);
  } else if (cmd === 'accept') {
    phase('review', s.batch);
    requireThat(hashFile(review) !== s.previousReview && verdict() === 'ACCEPT ' + s.batch,
      '请先由 Codex 追加本轮审核记录和结论');
    if (s.batch === 'C') s.proofs['3'] = evidenceFor('3');
    const checks = verifyWeb();
    requireThat(!getChanges(s).changed.length, '审核期间有新改动，须退回对应任务');
    checkProofs();
    s.phase = 'decision';
    s.reviewed = hashFile(review);
    event('Codex 复核通过 ' + s.batch);
    s.history.at(-1).checks = checks;
    save(s, '请用户决定是否通过 ' + s.batch + ' 批。');
  } else if (cmd === 'return') {
    requireThat(['review','decision','blocked'].includes(s.phase) && arg === s.batch, '当前不可退回');
    const order = Object.values(batches).flat();
    requireThat(args.length && args.every(x => order.includes(x) && s.proofs[x]), '指定已实施的返工步骤');
    requireThat(hashFile(review) !== (s.phase === 'review' ? s.previousReview : s.reviewed)
      && verdict() === 'RETURN ' + arg + ' ' + note, '需追加返工清单及 RETURN 行');
    s.queue = order.filter(x => args.includes(x) || s.queue.includes(x));
    if (s.phase === 'decision') s.decisions.push({ time: now(), batch: arg, reason: '退回 ' + note + '，见 REVIEW.md' });
    s.phase = 'develop';
    event('退回 ' + note);
    save(s, '先读 REVIEW.md 最新返工项，按原归属修复并回归。');
  } else if (cmd === 'approve') {
    phase('decision', s.batch);
    requireThat(note && hashFile(review) === s.reviewed && !getChanges(s).changed.length, '缺决策或审核后发生变化');
    checkProofs();
    s.decisions.push({ time: now(), batch: arg, reason: note });
    event('用户放行 ' + arg + ' ' + note);
    const next = { A: 'B', B: 'C' }[arg];
    if (next) {
      s.batch = next;
      s.phase = 'develop';
      s.queue = batches[next];
    } else s.phase = 'complete';
    save(s, next ? '进入 ' + next + ' 批，按已确认决定执行。' : '完成验收，保留工作树。');
  } else throw new Error('未知命令，请参阅 MASTER-PLAN.md');
}

export function run(args) {
  if (!args.length || ['task','status'].includes(args[0])) return main(args);
  const lock = file + '.lock';
  writeFileSync(lock, String(process.pid), { flag: 'wx' });
  try { main(args); } finally { unlinkSync(lock); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { run(process.argv.slice(2)); }
  catch (err) { console.error(err.message); process.exitCode = 1; }
}
