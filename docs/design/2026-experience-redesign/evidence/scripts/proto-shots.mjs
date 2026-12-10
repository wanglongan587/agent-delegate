import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..', '..');
const PROTO = path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/prototype');
// 输出目录可用 AD_SHOT_DIR 指定；**冻结快照必须用新目录名，禁止覆盖已评审的目录**
const OUT = process.env.AD_SHOT_DIR
  ? path.resolve(process.env.AD_SHOT_DIR)
  : path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/prototype');
fs.mkdirSync(OUT, { recursive: true });

const PW_ENTRY = path.join(process.env.LOCALAPPDATA, 'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
const { chromium } = await import(pathToFileURL(PW_ENTRY).href);

const hash = (f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(PROTO, f))).digest('hex').slice(0, 12);
const manifest = {
  generatedAt: new Date().toISOString(),
  files: Object.fromEntries(['index.html', 'styles.css', 'data.js', 'app.js'].map((f) => [f, hash(f)])),
  shots: [],
  assertions: [],
};

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => { errors.push(e.message); console.log('[pageerror]', e.message); });
page.on('console', (m) => { if (m.type() === 'error') console.log('[console.error]', m.text().slice(0, 200)); });

const url = pathToFileURL(path.join(PROTO, 'index.html')).href + '?proto=0';
await page.goto(url);
await page.waitForTimeout(400);

const shot = async (name) => {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  manifest.shots.push({ name, viewport: page.viewportSize() });
  console.log('[shot]', name);
};
const check = (name, ok, detail = '') => {
  manifest.assertions.push({ name, ok, detail });
  console.log(ok ? `[PASS] ${name}` : `[FAIL] ${name} ${detail}`);
};

/* ---------- F0. 收件箱主按钮必须能进验收台（R3 致命 A） ---------- */
await shot('01-inbox-light');
await page.click('[data-act="review-full"]');
await page.waitForTimeout(400);
const fromInbox = await page.evaluate(() => ({
  cls: document.querySelector('.app')?.className ?? '',
  toast: document.getElementById('toasts')?.textContent ?? '',
}));
check('收件箱 · 交付卡「全宽审阅」能进入全宽审阅', fromInbox.cls.includes('app--review') && !fromInbox.toast.includes('还没有计划'), JSON.stringify(fromInbox));
await page.click('[data-act="review-exit"]');
await page.waitForTimeout(250);
await page.click('[data-act="open"][data-arg="t4"]');
await page.waitForTimeout(250);
await page.click('[data-act="ev-tab"][data-arg="files"]').catch(() => {});
await page.waitForTimeout(250);
const sideFiles = await page.evaluate(() => ({
  thread: window.__state.threadId,
  filesShown: document.querySelectorAll('.evidence .filecard').length,
}));
check('侧栏「文件」标签 · 无计划线程不列出别的线程文件', sideFiles.filesShown === 0, JSON.stringify(sideFiles));
await page.click('[data-act="open"][data-arg="t1"]');
await page.waitForTimeout(250);

/* ---------- A. 渲染完整性（R2 致命 A） ---------- */
await page.click('[data-act="open"][data-arg="t1"]');
await page.waitForTimeout(250);
await page.click('[data-act="review-full"]');
await page.waitForTimeout(400);
const integrity = await page.evaluate(() => {
  const files = window.AD.FILES;
  const out = [];
  for (const [path, f] of Object.entries(files)) {
    const card = document.getElementById(`file-${path}`);
    const renderedLines = card ? card.querySelectorAll('.ev-diff .ln').length : -1;
    const expected = f.hunks.reduce((a, h) => a + h.lines.length, 0); // hunk 头在 .hunk-bar 里，不计入 .ev-diff
    const heads = f.hunks.map((h) => h.head);
    const missingHeads = heads.filter((hd) => !card || !card.textContent.includes(hd));
    const comment = card ? card.querySelector('.ev-comment input') : null;
    const commentBox = comment ? comment.getBoundingClientRect() : null;
    const cardBox = card ? card.getBoundingClientRect() : null;
    out.push({
      path, renderedLines, expected, missingHeads,
      commentVisible: Boolean(commentBox && commentBox.height >= 20),
      commentInsideCard: Boolean(commentBox && cardBox && commentBox.bottom <= cardBox.bottom + 2),
      clipped: card ? card.scrollHeight > card.clientHeight + 1 : true,
    });
  }
  return out;
});
for (const r of integrity) {
  check(`渲染完整性 · ${r.path} 行数`, r.renderedLines === r.expected, `rendered=${r.renderedLines} expected=${r.expected}`);
  check(`渲染完整性 · ${r.path} hunk 头齐全`, r.missingHeads.length === 0, `missing=${r.missingHeads.join(',')}`);
  check(`渲染完整性 · ${r.path} 评论框可见且未被裁`, r.commentVisible && r.commentInsideCard && !r.clipped, JSON.stringify(r));
}
await shot('03-review-full');

/* ---------- B. hunk 级真状态（R1 致命 1 判据 C） ---------- */
await page.click('[data-act="hunk"][data-arg="src/engine/parser.ts|h1|accept"]');
await page.click('[data-act="hunk"][data-arg="src/engine/parser.test.ts|h2|reject"]');
await page.waitForTimeout(250);
const hunkStates = await page.evaluate(() => {
  const st = window.__state;
  return Object.fromEntries(Object.entries(st.files).map(([p, v]) => [p, v.hunks.map((h) => h.state)]));
});
check('hunk 级真状态 · 接受一个 hunk 后其余仍为未看', hunkStates['src/engine/parser.test.ts'][0] === 'pending', JSON.stringify(hunkStates));
await shot('04-review-hunk-states');

await page.click('[data-act="diff-mode"][data-arg="split"]');
await page.waitForTimeout(250);
await shot('05-review-split');
await page.click('[data-act="diff-mode"][data-arg="unified"]');

/* ---------- C. 合入 gate（R2 致命 B / C） ---------- */
const gateBefore = await page.evaluate(() => {
  const btn = document.querySelector('.ev-foot [data-act="merge-open"]');
  return { disabled: btn?.disabled ?? null, why: document.querySelector('.ev-foot .gate-why')?.textContent ?? '' };
});
check('合入 gate · 冲突未解决 + hunk 未决定时不可合入', gateBefore.disabled === true && /冲突|hunk/.test(gateBefore.why), JSON.stringify(gateBefore));

await page.click('[data-act="review-exit"]');
await page.waitForTimeout(200);
await page.click('[data-act="surface"][data-arg="inbox"]');
await page.waitForTimeout(250);
await page.click('[data-act="conflict"][data-arg="i4:agent"]');
await page.waitForTimeout(250);
await page.click('[data-act="open"][data-arg="t1"]');
await page.waitForTimeout(250);
await page.click('[data-act="review-full"]');
await page.waitForTimeout(300);
await page.click('[data-act="accept-all"]');
await page.waitForTimeout(200);
await page.click('.ev-foot input[data-act="force-merge"]');
await page.waitForTimeout(200);
await shot('05b-review-gate-after-decisions');
await page.click('.ev-foot input[data-act="bulk-ack"]');
await page.waitForTimeout(200);
const gateAfter = await page.evaluate(() => {
  const btn = document.querySelector('.ev-foot [data-act="merge-open"]');
  return { disabled: btn?.disabled ?? null, why: document.querySelector('.ev-foot .gate-why')?.textContent ?? '' };
});
check('合入 gate · 全部决定 + 解冲突 + override + 批量确认后可合入', gateAfter.disabled === false, JSON.stringify(gateAfter));

await page.click('[data-act="merge-open"]');
await page.waitForTimeout(300);
const dialogText = await page.evaluate(() => document.querySelector('.receipt-dialog')?.textContent ?? '');
check('回执只说真话 · 不含"将先解冲突再合入"', !dialogText.includes('将先解冲突'), dialogText.slice(0, 200));
check('回执写明未决定 hunk 的去向与 override 失败', /hunk/.test(dialogText) && /验证失败/.test(dialogText), dialogText.slice(0, 300));
await shot('06-merge-dialog');

await page.click('[data-act="merge-confirm"]');
await page.waitForTimeout(400);
const toastText = await page.evaluate(() => document.getElementById('toasts')?.textContent ?? '');
check('toast 不渲染 HTML', !toastText.includes('<span'), toastText.slice(0, 200));
await page.click('[data-act="review-exit"]');
await page.waitForTimeout(300);
const afterMerge = await page.evaluate(() => ({
  head: document.querySelector('.page-head .chip')?.textContent ?? '',
  sidebarMark: document.querySelector('.tree-item[aria-current="true"] .mark')?.className ?? '',
  inboxCount: document.querySelector('.attend-count')?.textContent ?? '0',
}));
check('合入后状态刷新 · 线程不再是"需要你"、侧栏不再琥珀',
  afterMerge.head.length > 0 && !afterMerge.head.includes('需要你') && !afterMerge.sidebarMark.includes('attend'),
  JSON.stringify(afterMerge));
await shot('07-thread-merged');

/* ---------- E. 演示数据一致性（R2 致命 D） ---------- */
const demo = await page.evaluate(() => {
  const pendingPlans = window.AD.INBOX.filter((i) => i.kind === 'plan').map((i) => i.thread);
  const runningWrites = window.AD.RUNNING.filter((r) => /改/.test(r.verb)).map((r) => r.thread);
  const perms = window.AD.INBOX.filter((i) => i.kind === 'perm').map((i) => i.thread);
  const approved = Object.values(window.AD.THREADS).filter((t) => t.planApproved).map((t) => t.id);
  return { pendingPlans, runningWrites, perms, approved };
});
check('演示数据 · 待批准计划的线程没有执行动作与权限请求',
  demo.pendingPlans.every((id) => !demo.runningWrites.includes(id) && !demo.perms.includes(id)), JSON.stringify(demo));
check('演示数据 · 权限请求所属线程的计划已批准', demo.perms.every((id) => demo.approved.includes(id)), JSON.stringify(demo));
const mutex = await page.evaluate(() => {
  const byThread = {};
  for (const i of window.AD.INBOX) {
    if (i.kind !== 'plan' && i.kind !== 'revising') continue;
    byThread[i.thread] = byThread[i.thread] ?? [];
    byThread[i.thread].push(i.kind);
  }
  return byThread;
});
check('演示数据 · 同一线程不同时有「待你批准」与「计划需修订」', Object.values(mutex).every((kinds) => !(kinds.includes('plan') && kinds.includes('revising'))), JSON.stringify(mutex));


/* ---------- F. 全宽审阅作用域守卫（R2 致命 C） ---------- */
await page.click('[data-act="open"][data-arg="t4"]');
await page.waitForTimeout(250);
await page.keyboard.press('Control+Shift+\\');
await page.waitForTimeout(300);
const guard = await page.evaluate(() => ({ full: document.querySelector('.app')?.className.includes('app--review'), toast: document.getElementById('toasts')?.textContent ?? '' }));
check('全宽审阅守卫 · 无计划线程被拒绝', !guard.full && /还没有计划/.test(guard.toast), JSON.stringify(guard));
await shot('08-thread-plan-approval');

/* ---------- G. 圆桌（R2 M3/M4/M5） ---------- */
await page.click('[data-act="open"][data-arg="r1"]');
await page.waitForTimeout(300);
const room = await page.evaluate(() => {
  const last = window.AD.THREADS.r1.speeches.at(-1).agent;
  const lastName = window.AD.AGENTS[last].name;
  const who = document.querySelector('.queue-bar .who')?.textContent ?? '';
  const why = document.querySelector('.queue-bar .why')?.textContent ?? '';
  const whyBox = document.querySelector('.queue-bar .why')?.getBoundingClientRect();
  return { last, lastName, who, why, whyVisible: Boolean(whyBox && whyBox.height > 0) };
});
check('圆桌 · 下一位不等于刚说完的人', room.who.trim() !== room.lastName, JSON.stringify(room));
const whyFit = await page.evaluate(() => {
  const el = document.querySelector('.queue-bar .why');
  return { scroll: el.scrollWidth, client: el.clientWidth };
});
check('圆桌 · 理由可完整阅读（不截断）', whyFit.scroll <= whyFit.client + 1, JSON.stringify({ room, whyFit }));
await shot('09-room');
await page.click('[data-act="req-card"]');
await page.waitForTimeout(300);
const roomEv = await page.evaluate(() => document.querySelector('.evidence')?.textContent ?? '');
check('圆桌 · 证据台不再写"未生成"', !roomEv.includes('未生成'), roomEv.slice(0, 120));
await shot('10-room-reqcard');
await page.click('[data-act="req-handoff"]');
await page.waitForTimeout(400);
await shot('11-handoff-new-thread');
await page.click('[data-act="back-to-room"]');
await page.waitForTimeout(300);

/* ---------- H. 记忆与规则 / 设置 / 日志 ---------- */
await page.click('[data-act="surface"][data-arg="assets"]');
await page.waitForTimeout(300);
await shot('12-rules');
await page.click('[data-act="rule-edit"][data-arg="r1"]');
await page.waitForTimeout(250);
await shot('13-rule-edit');
await page.click('[data-act="rule-cancel"]');
await page.click('[data-act="surface"][data-arg="settings"]');
await page.waitForTimeout(300);
await shot('14-settings-engines');
await page.click('[data-act="settings-tab"][data-arg="roster"]');
await page.waitForTimeout(300);
await shot('15-settings-roster');
await page.click('[data-act="open"][data-arg="t1"]');
await page.waitForTimeout(250);
await page.click('[data-act="syslog"]');
await page.waitForTimeout(300);
const syslogBox = await page.evaluate(() => {
  const dock = document.querySelector('.syslog-dock')?.getBoundingClientRect();
  const composer = document.querySelector('.composer')?.getBoundingClientRect();
  return { dock: dock ? { top: dock.top, bottom: dock.bottom } : null, composer: composer ? { top: composer.top } : null };
});
/* ---------- D. 数字同源（R2 致命 D） ---------- */
const numbers = await page.evaluate(() => {
  const files = window.AD.FILES;
  const per = {};
  for (const [p, f] of Object.entries(files)) {
    let add = 0, del = 0;
    for (const h of f.hunks) for (const l of h.lines) { if (l[0] === 'add') add += 1; if (l[0] === 'del') del += 1; }
    per[p] = `+${add} −${del}`;
  }
  const syslog = document.querySelector('.syslog-body')?.textContent ?? '';
  return { per, syslog };
});
check('数字同源 · 系统日志里的子任务规模与 diff 一致',
  numbers.syslog.includes(numbers.per['src/engine/parser.ts']) && numbers.syslog.includes(numbers.per['docs/ARCHITECTURE.md']),
  JSON.stringify(numbers));

check('系统日志 · 停靠而非遮挡（不覆盖输入框）', Boolean(syslogBox.dock && syslogBox.composer && syslogBox.dock.bottom <= syslogBox.composer.top + 1), JSON.stringify(syslogBox));
await shot('16-syslog');
await page.click('[data-act="syslog-close"]');

/* ---------- H2. 放弃交付后不得显示"已合入"（R3 致命 C） ---------- */
await page.evaluate(() => {
  const st = window.__state;
  st.delivery = 'pending';
  st.merged = false;
  st.conflictResolved = false;
  st.inbox.forEach((i) => { if (i.kind === 'delivery' || i.kind === 'conflict') i.resolved = false; });
});
await page.click('[data-act="surface"][data-arg="inbox"]');
await page.waitForTimeout(350);
await page.click('[data-act="drop-open"]');
await page.waitForTimeout(300);
await page.click('[data-act="drop-confirm"]');
await page.waitForTimeout(400);
await page.click('[data-act="open"][data-arg="t1"]');
await page.waitForTimeout(350);
const dropped = await page.evaluate(() => ({
  receipt: document.querySelector('.receipt')?.textContent ?? '',
  cls: document.querySelector('.receipt')?.className ?? '',
  delivery: window.__state.delivery,
}));
check('放弃交付 · 线程显示"已放弃"而非"已合入 main"', dropped.delivery === 'dropped' && dropped.receipt.includes('已删除') && !dropped.receipt.includes('merge commit'), JSON.stringify(dropped));
await shot('07b-thread-dropped');
// 恢复演示状态（后续截图需要待验收态）
await page.evaluate(() => {
  const st = window.__state;
  st.delivery = 'pending';
  st.merged = false;
  st.inbox.forEach((i) => { if (i.kind === 'delivery' || i.kind === 'conflict') i.resolved = false; });
  st.conflictResolved = false;
});
await page.waitForTimeout(200);

/* ---------- I. 命令面板 / 主题 / 首启 / 四档视口 ---------- */
await page.click('[data-act="surface"][data-arg="inbox"]');
await page.waitForTimeout(250);
await page.keyboard.press('Control+k');
await page.waitForTimeout(300);
await shot('17-palette');
await page.keyboard.press('Escape');
await page.click('[data-act="theme"]');
await page.waitForTimeout(300);
await shot('18-inbox-dark');
await page.click('[data-act="open"][data-arg="t1"]');
await page.waitForTimeout(250);
await page.click('[data-act="review-full"]');
await page.waitForTimeout(300);
await shot('19-review-dark');
await page.click('[data-act="review-exit"]');
await page.click('[data-act="surface"][data-arg="inbox"]');
await page.waitForTimeout(200);
await page.click('[data-act="theme"]');
await page.waitForTimeout(200);

await page.goto(url + '&firstrun=1');
await page.waitForTimeout(400);
await shot('20-first-run');
await page.click('[data-act="firstrun-pick"]');
await page.waitForTimeout(350);
const firstRunCopy = await page.evaluate(() => document.querySelector('.promises')?.textContent ?? '');
const inboxKinds = await page.evaluate(() => [...new Set(window.AD.INBOX.map((i) => i.kind))]);
const promiseWords = { plan: '计划要批准', revising: '计划需修订', perm: '越出边界', delivery: '交付要验收', conflict: '有冲突', stalled: '卡住', 'perm-auto': '越出边界' };
check('首启承诺枚举 === 收件箱 kind 集合', inboxKinds.every((k) => promiseWords[k] && firstRunCopy.includes(promiseWords[k])), JSON.stringify({ inboxKinds, firstRunCopy: firstRunCopy.slice(0, 200) }));
await shot('21-first-run-found');
await page.click('[data-act="firstrun-intent"][data-arg="ask"]');
await page.waitForTimeout(350);
const freshThread = await page.evaluate(() => ({ turns: document.querySelectorAll('.turn').length, surface: document.querySelector('.page-head .current')?.textContent }));
check('首启意图 · 落到新建空线程', freshThread.turns === 0, JSON.stringify(freshThread));
// 首启 review 路径（v3 曾崩溃）
await page.goto(url + '&firstrun=1');
await page.waitForTimeout(300);
await page.click('[data-act="firstrun-pick"]');
await page.waitForTimeout(250);
await page.click('[data-act="firstrun-intent"][data-arg="review"]');
await page.waitForTimeout(400);
const freshRoom = await page.evaluate(() => ({ who: document.querySelector('.queue-bar .who')?.textContent ?? '', speeches: document.querySelectorAll('.speech').length }));
check('首启意图 · 评审路径不崩溃且有默认下一位', freshRoom.who.length > 0 && freshRoom.speeches === 0 && errors.length === 0, JSON.stringify({ freshRoom, errors }));
// 首启 plan 路径
await page.goto(url + '&firstrun=1');
await page.waitForTimeout(300);
await page.click('[data-act="firstrun-pick"]');
await page.waitForTimeout(250);
await page.click('[data-act="firstrun-intent"][data-arg="plan"]');
await page.waitForTimeout(350);
const planIntent = await page.evaluate(() => ({ composer: document.getElementById('composer')?.value ?? '', turns: document.querySelectorAll('.turn').length }));
check('首启意图 · 计划路径预填指令且落到空线程', planIntent.composer.length > 0 && planIntent.turns === 0, JSON.stringify(planIntent));

await page.setViewportSize({ width: 900, height: 800 });
await page.waitForTimeout(500);
await shot('22-narrow-900');
const narrow = await page.evaluate(() => {
  const stage = document.getElementById('center-pane')?.getBoundingClientRect();
  return { stageWidth: stage ? stage.width : 0, inner: window.innerWidth };
});
check('窄屏 · 舞台占满宽', narrow.stageWidth >= narrow.inner - 2, JSON.stringify(narrow));
await page.setViewportSize({ width: 1280, height: 800 });
await page.waitForTimeout(400);
await shot('23-1280');
await page.setViewportSize({ width: 1920, height: 1080 });
await page.waitForTimeout(400);
await shot('24-wide-1920');

/* ---------- I2. 四档视口的渲染完整性（R3 §4.4-5） ---------- */
const runIntegrity = async (label) => {
  // 窄屏侧栏是抽屉，用命令面板导航（与真实用户路径一致）
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(200);
  await page.keyboard.type('渲染管线重构');
  await page.waitForTimeout(200);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  await page.click('[data-act="review-full"]');
  await page.waitForTimeout(350);
  const res = await page.evaluate(() => {
    const files = window.AD.FILES;
    const out = [];
    for (const [path, f] of Object.entries(files)) {
      const card = document.getElementById(`file-${path}`);
      const rendered = card ? card.querySelectorAll('.ev-diff .ln').length : -1;
      const expected = f.hunks.reduce((a, h) => a + h.lines.length, 0);
      const missing = f.hunks.map((h) => h.head).filter((hd) => !card || !card.textContent.includes(hd));
      out.push({ path, rendered, expected, missing, clipped: card ? card.scrollHeight > card.clientHeight + 1 : true });
    }
    return out;
  });
  for (const r of res) {
    check(`渲染完整性@${label} · ${r.path}`, r.rendered === r.expected && r.missing.length === 0 && !r.clipped, JSON.stringify(r));
  }
  await page.click('[data-act="review-exit"]').catch(() => {});
  await page.waitForTimeout(200);
};
await page.setViewportSize({ width: 900, height: 800 });
await page.waitForTimeout(300);
await runIntegrity('900');
await page.setViewportSize({ width: 1280, height: 800 });
await page.waitForTimeout(300);
await runIntegrity('1280');
await page.setViewportSize({ width: 1920, height: 1080 });
await page.waitForTimeout(300);
await runIntegrity('1920');
await page.setViewportSize({ width: 1440, height: 900 });
await page.waitForTimeout(300);

/* ---------- J. 语义色白名单（R1 M3 / R2 §9.2） ---------- */
const css = fs.readFileSync(path.join(PROTO, 'styles.css'), 'utf8');
const attendUses = [...css.matchAll(/^([^\n{}]*)\{[^{}]*var\(--sig-attend\)[^{}]*\}/gm)].map((m) => m[1].trim());
const allowed = /mark--attend|attend-count|inbox-card|perm-|why|unresolved|chip--attend|fail-line|toast\[data-level='attend'\]|inbox-card--later|attend-dock/;
const bad = attendUses.filter((sel) => !allowed.test(sel));
check('语义色白名单 · --sig-attend 只出现在"需要你"相关选择器', bad.length === 0, bad.join(' | '));

check('运行期无 pageerror', errors.length === 0, errors.join(' | '));
manifest.errors = errors;
fs.writeFileSync(path.join(OUT, 'MANIFEST.json'), JSON.stringify(manifest, null, 2));
fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(manifest.assertions, null, 2));
const failed = manifest.assertions.filter((a) => !a.ok);
console.log(`\nassertions: ${manifest.assertions.length - failed.length}/${manifest.assertions.length} passed, page errors: ${errors.length}`);
if (failed.length) console.log('FAILED:', failed.map((f) => f.name).join(' ; '));
await browser.close();
