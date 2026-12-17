// 原型问题：同一组决策，在队列、逐行展开、单件专注三种布局中，哪一种最容易安全处理？
// ?variant=A|B|C，复用同一份内存数据。仅由原型 index.html 加载。
const options = new URLSearchParams(location.search);
const variants = { A: '双栏队列', B: '折叠列表', C: '单件专注' };
const desk = {
  variant: Object.hasOwn(variants, options.get('variant')) ? options.get('variant') : 'A',
  group: 'now', selected: 'i1', newest: false, history: [], confirm: '', closed: false,
};
const kinds = {
  perm: ['shield', '权限请求', '推送到远程 main', '允许推送到 main 分支吗？'],
  plan: ['plan', '计划审批', '升级 Vitest 到 3.x', '批准依赖升级计划吗？'],
  revising: ['edit', '计划修订', '补充 SSO 回跳校验', '扩大登录校验范围吗？'],
  delivery: ['package', '交付验收', '渲染管线归一化', '审阅渲染管线重构'],
  conflict: ['branch', '合并冲突', '解决 parser.ts 冲突', '两个分支改了同一段代码'],
  stalled: ['clock', '暂无进展', 'OpenCode 未输出', '已有 20 分钟没有新输出'],
  'perm-auto': ['file', '越界写入', '检查 session.ts', 'Pi 已写入范围外的文件'],
};
const paths = {
  edit: 'M13 6H5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-7M10 11 19 2l3 3-9 9-4 1z',
  package: 'M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5V13',
  copy: 'M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM15 5V3H3v12h2',
  sort: 'M4 6h11M4 12h8M4 18h5M18 9v11m-3-3 3 3 3-3',
  arrow: 'M5 12h14m-6-6 6 6-6 6',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  history: 'M3 12a9 9 0 1 1 2.6 6.4M3 5v7h6M12 7v5l4 2',
  down: 'm6 9 6 6 6-6',
  screen: 'M4 4h16v12H4zM12 16v4M8 20h8',
  prompt: 'm5 6 6 6-6 6m8 0h6',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
};
for (const [id, path] of Object.entries(paths)) {
  window.AD.ICONS[id] = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
}
const logo = `<svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="currentColor"/><path fill="var(--bg-surface)" d="M5 23 14 8h4L9 23zm7 0 7.5-12.5L27 23h-5l-2.5-4.5L17 23z"/></svg>`;

// 一个原创的等距线稿。图层表示本地工作树，盾牌表示等待授权。
function guardArt() {
  return `<svg class="guard" viewBox="0 0 220 148" aria-hidden="true" fill="none" stroke-linejoin="round">
    <defs>
      <pattern id="dots" width="11" height="11" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r=".85" fill="currentColor" opacity=".36"/></pattern>
      <linearGradient id="plate"><stop stop-color="#ffdb94"/><stop offset="1" stop-color="#fff3d6"/></linearGradient>
      <linearGradient id="amber" x2=".7" y2="1"><stop stop-color="#ffcd70"/><stop offset="1" stop-color="#f29a32"/></linearGradient>
    </defs>
    <rect width="220" height="148" fill="url(#dots)"/>
    <g stroke="currentColor" stroke-width="1.2" stroke-linecap="round">
      <path d="m16 97 38 22 104-60 34 20M41 53l36 21m81 28 38 22M135 43l40-23" stroke-dasharray="3 4"/>
      <path d="m48 94 63-35 63 35v8l-63 35-63-35Z" fill="var(--bg-surface)"/>
      <path d="m48 94 63 35 63-35m-63 35v8"/>
      <path d="m48 81 63-35 63 35v8l-63 35-63-35Z" fill="url(#plate)"/>
      <path d="m48 81 63 35 63-35-63-35Z" fill="#fff7e7"/><path d="M111 116v8"/>
      <path d="m63 81 48-27 48 27-48 27Z" stroke-dasharray="2 3" opacity=".7"/>
      <g fill="var(--bg-surface)"><circle cx="41" cy="53" r="3"/><circle cx="192" cy="79" r="3"/><circle cx="175" cy="20" r="3"/></g>
      <path d="M84 29 112 18l7 3 23 19v21q0 25-34 40l-7-3q-20-18-17-48Z" fill="#f3a33b"/>
      <path d="M91 32q15-1 28-11 8 13 23 19v20q0 26-34 41-20-18-17-49Z" fill="url(#plate)"/>
      <path d="M97 38q11-1 21-9 6 10 18 15v15q0 21-26 34-16-15-13-41Z" fill="url(#amber)"/>
      <path d="m106 60 7 8 14-17" stroke="#fffcf4" stroke-width="4"/>
      <path d="M64 28v10m-5-5h10m98 15v7m-3.5-3.5h7"/>
    </g></svg>`;
}

function visibleItems() {
  if (desk.group === 'history') return desk.history;
  const items = inboxOpen().filter(i => i.blocking === (desk.group === 'now'));
  const rank = Object.keys(kinds);
  const age = i => i.ago.includes('分钟') ? parseInt(i.ago) * 60 : parseInt(i.ago) || 0;
  return items.sort((a,b) => desk.newest ? age(a)-age(b) : rank.indexOf(a.kind)-rank.indexOf(b.kind));
}
function selectedItem() {
  const list = visibleItems();
  return list.find(i => i.id === desk.selected) || list[0];
}
function queueRow(i, selected) {
  const [glyph,label,subject] = kinds[i.kind];
  return `<button class="ticket" data-act="select-item" data-arg="${i.id}" aria-pressed="${selected}">
    <span class="symbol">${icon(glyph)}</span>
    <span class="ticket-text"><strong>${subject}</strong><span>${label} <i>·</i> ${esc(THREADS[i.thread].title)}</span></span>
    <time>${i.outcome ? icon('check') : i.ago}</time>
  </button>`;
}
function action(label, act, arg = '', style = '') {
  return `<button class="btn ${style}" data-act="${act}" data-arg="${arg}">${label}</button>`;
}
function detail(i) {
  const [glyph,label,,question] = kinds[i.kind];
  const t = THREADS[i.thread];
  const stats = totals();
  const primary = 'btn--primary';
  const link = 'btn--ghost';
  let body, buttons;
  if (i.outcome) {
    body = `<div class="outcome">${icon('check')}<strong>${esc(i.outcome)}</strong></div><p>${esc(i.cmd || i.summary || i.detail || i.what || i.title)}</p>`;
    buttons = action('打开线程','open',i.thread);
  } else if (i.kind === 'perm') {
    body = `<div class="shell">${icon('prompt')}<code>${esc(i.cmd)}</code>
      <button data-act="copy-command" title="复制命令" aria-label="复制命令">${icon('copy')}</button></div>
      <dl class="risks">
        <dt>${icon('lock')}拦截原因</dt><dd>任务只允许修改 <code>src/auth/redirect.ts</code>，推送还需要网络写入权限。</dd>
        <dt>${icon('branch')}影响范围</dt><dd>将更新远程仓库的 <code>main</code> 分支。<strong>推送后无法撤回。</strong></dd>
      </dl>`;
    buttons = action('本会话允许…','confirm-choice','session',link+' minor') +
      action('拒绝','perm',i.id+':deny') + action(icon('check')+'仅允许本次','perm',i.id+':once',primary);
  } else if (i.kind === 'plan') {
    body = `<div class="steps">${i.steps.map(s => `<div>${mono(s.owner)}<div><b>${esc(s.name)}</b><code>${esc(s.allow)}</code><code>${esc(s.verify)}</code></div></div>`).join('')}</div>
      <small>路径已校验，互不重叠。批准后才会创建工作树并修改文件。</small>`;
    buttons = action('要求调整','plan-adjust',i.id)+action('批准执行','approve',i.id,primary);
  } else if (i.kind === 'revising') {
    body = `<p>${esc(i.detail)}</p><div class="changes"><code>  src/auth/redirect.ts</code><code>+ src/auth/sso.ts</code><code>+ src/auth/sso.test.ts</code></div><small>批准后，规划者会重新提交执行计划。</small>`;
    buttons = action('中止计划…','confirm-choice','abort',link+' minor')+action('批准修订','revise',i.id+':approve',primary);
  } else if (i.kind === 'delivery') {
    body = `<div class="outcome">${diffnum(stats.add,stats.del)} · ${stats.pending} 个改动块待审 · ${i.verify}</div>
      <p>${state.conflictResolved ? '分支冲突已解决。' : 'main 已前进 3 次提交，parser.ts 存在冲突。'}有 1 个子任务验证失败。</p>
      <small>只有在全宽审阅中逐项确认后，才能合入 main。</small>`;
    buttons = (state.conflictResolved ? '' : action('处理冲突','select-item','i4'))+action(icon('expand')+'全宽审阅','review-full',i.thread,'btn--verify');
  } else if (i.kind === 'conflict') {
    body = `<p>${esc(i.detail)}</p><p>委派解决后仍需审阅代码，修改不会自动合入。</p>`;
    buttons = action('放弃交付…','drop-open',i.id,link+' minor')+action('查看改动','review-full',i.thread)+action('委派解决冲突','conflict',i.id+':agent',primary);
  } else if (i.kind === 'stalled') {
    body = '<p>OpenCode 正在为登录跳转补回归用例。可以补充指引，或停止这一轮并保留现有改动。</p>';
    buttons = action('停止…','confirm-choice','s3',link+' minor')+action('知道了','later',i.id)+action('插话','steer','s3',primary);
  } else {
    body = `<p>${esc(i.what)}</p><p>${esc(i.impact)}。请在验收时检查这份文件。</p>`;
    buttons = action('查看线程','open',i.thread)+action('知道了','later',i.id,primary);
  }
  return `<article class="decision" data-kind="${i.kind}" aria-label="${label}">
    <div class="decision-top">
      <div class="decision-title">
        <div class="eyebrow"> <span class="tag ${i.blocking && !i.outcome ? 'attention':''}">${icon(glyph)}${label}</span>${i.outcome ? '已处理' : i.ago}</div>
        <h2>${question}</h2>
        <div class="origin">${mono(i.agent)} ${esc(AGENTS[i.agent].name)}<i>/</i>
          <button data-act="open" data-arg="${t.id}">${esc(t.title)}${icon('ext')}</button>
        </div>
      </div>
      ${i.kind === 'perm' && !i.outcome ? guardArt() : ''}
    </div>
    <div class="decision-body">${body}</div>
    <footer>${buttons}</footer>
  </article>`;
}

function activity() {
  const running = RUNNING.filter(r => !r.stalled);
  if (!running.length) return '';
  return `<section class="activity"><button class="activity-head" data-act="activity" aria-expanded="${!desk.fold}">
    ${icon('activity')}正在运行 <span>${running.length}</span>${icon('down')}</button>
    ${desk.fold ? '' : running.map(r => `<div class="active-row">
      ${mono(r.agent)}<b>${esc(AGENTS[r.agent].name)}</b>
      <span class="work">${esc(r.verb)}</span>
      <button class="source" data-act="open" data-arg="${r.id === 's1' ? 'r1':'t2'}">${esc(r.thread)}${icon('ext')}</button>
      <time>${mark('run')}${r.elapsed} 秒</time>
      <button class="interrupt" data-act="steer" data-arg="${r.id}">${icon('comment')}插话</button>
      <button class="halt" data-act="confirm-choice" data-arg="${r.id}" aria-label="停止${esc(r.thread)}" title="停止本轮">${icon('stop')}</button>
    </div>`).join('')}</section>`;
}
function renderInbox() {
  const open = inboxOpen();
  const count = open.filter(i => i.blocking).length;
  const items = visibleItems();
  const active = selectedItem();
  const groups = [['now','需要你',count],['later','稍后查看',open.length-count],['history','已处理',desk.history.length]];
  const controls = `<div class="desk-bar">
    <h1>收件箱</h1>
    <div class="groups">${groups.map(([id,name,n])=>`<button data-act="group" data-arg="${id}" aria-pressed="${desk.group===id}">${name}<span>${n}</span></button>`).join('')}</div>
    ${desk.group==='history' ? '' : action(icon('sort')+(desk.newest?'最新优先':'优先级'),'sort','','btn--ghost sort')}
  </div>`;
  let content;
  if (!active) {
    content = `<section class="clear">${icon('inbox')}<h2>${({now:'需要你的事都处理完了',later:'暂无提醒',history:'还没有处理记录'})[desk.group]}</h2>
      ${desk.group==='now' ? action('查看处理记录','group','history') : action('返回待处理','group','now')}</section>`;
  } else if (desk.variant==='B') {
    content = `<div class="feed">${items.map(i => queueRow(i,i===active)+(i===active && !desk.closed ? detail(i):'')).join('')}</div>`;
  } else if (desk.variant==='C') {
    content = `<div class="single"><div class="stepper">
      <button data-act="move" data-arg="-1" aria-label="上一件">${icon('chev','prev')}</button>
      <span>第 ${items.indexOf(active)+1} 件，共 ${items.length} 件</span>
      <button data-act="move" data-arg="1" aria-label="下一件">${icon('chev')}</button></div>
      ${detail(active)}</div>`;
  } else {
    content = `<div class="split"><select aria-label="切换事项" id="mobile-items">${items.map((i,k)=>`<option value="${i.id}" ${i===active?"selected":""}>${k+1} / ${items.length}　${kinds[i.kind][1]} · ${kinds[i.kind][2]}</option>`).join("")}</select><div class="tickets">${items.map(i => queueRow(i,i===active)).join('')}</div>${detail(active)}</div>`;
  }
  return `<div class="page-head desk-head">
    <button class="btn btn--icon btn--ghost" data-act="drawer" aria-label="切换导航">${icon('panel','prev')}</button>
    <span class="repo">${icon('folder')} repo <i>/</i> ${icon('branch')} main</span>
    <div class="head-actions">
      <button class="btn btn--ghost btn--icon" data-act="theme" title="切换主题" aria-label="切换主题">${icon(state.theme==='dark'?'sun':'moon')}</button>
      ${action(icon('room')+'新圆桌','new-room')}
      ${action(icon('plus')+'新对话','new-thread','','btn--primary')}
    </div></div>
    <div class="stage-scroll desk-scroll"><div class="desk layout-${desk.variant}">
      ${state.away && !state.briefDismissed ? `<div class="brief row-between"><b>离开 42 分钟，${count} 件事等你处理</b>${action('知道了','brief-dismiss')}</div>`:''}
      ${controls}${content}${activity()}
    </div></div>`;
}
function switchVariant(delta) {
  const keys = Object.keys(variants);
  desk.variant = keys[(keys.indexOf(desk.variant)+delta+keys.length)%keys.length];
  desk.closed = false;
  const url = new URL(location.href);
  url.searchParams.set('variant',desk.variant);
  try { history.replaceState(null,'',url); }
  catch { location.href = url.href; }
}
function updatePrototypeControls() {
  const bar = document.getElementById('layouts');
  bar.hidden = options.get('proto')==='0' || state.firstRun || state.reviewFull || state.surface!=='inbox';
  bar.innerHTML = `<button data-act="variant" data-arg="-1" aria-label="上一种布局">${icon('chev','prev')}</button>
    <span>${desk.variant} · ${variants[desk.variant]}</span>
    <button data-act="variant" data-arg="1" aria-label="下一种布局">${icon('chev')}</button>`;
}
function choose(id) {
  desk.closed = desk.variant==='B' && !desk.closed && selectedItem()?.id===id;
  desk.selected = id;
}
function moveItem(delta) {
  const items = visibleItems();
  if (!items.length) return;
  desk.selected = items[(items.indexOf(selectedItem())+delta+items.length)%items.length].id;
  desk.closed = false;
}
function confirmation() {
  if (!desk.confirm) return '';
  const [title,desc,accept] = ({
    session:['允许本会话的后续推送？','本次及后续同类推送会直接写入远程 main，不再逐次询问。会话结束后恢复询问。','本会话允许'],
    abort:['中止登录跳转修复？','未完成的子任务将停止，临时工作树和未提交改动将被删除。main 保持不变。','中止计划'],
  })[desk.confirm] || ['停止这一轮？','会保留已经完成的修改。尚未完成的步骤不会继续执行。','停止本轮'];
  return `<dialog class="confirm" aria-labelledby="confirm-title"><h2 id="confirm-title">${title}</h2>
    <p>${desc}</p><div class="row">${action('取消','cancel-choice')+action(accept,'finish-choice','','btn--primary')}</div></dialog>`;
}
function afterInboxRender() {
  const dialog = document.querySelector('.confirm');
  if (dialog) {
    dialog.addEventListener('cancel', () => { desk.confirm = ''; });
    dialog.showModal();
  }
  if (desk.reveal) {
    const target = document.querySelector('.decision');
    if (target && (desk.variant==='B' || innerWidth<768)) target.scrollIntoView({block:'nearest'});
    desk.reveal = false;
  }
}
const inboxActions = {
  group: arg => { desk.group=arg; desk.selected=null; desk.closed=false; },
  'select-item': arg => { choose(arg); desk.reveal = true; },
  variant: arg => switchVariant(Number(arg)),
  sort: () => { desk.newest=!desk.newest; },
  move: arg => moveItem(Number(arg)),
  activity: () => { desk.fold=!desk.fold; },
  'confirm-choice': arg => { desk.confirm=arg; },
  'cancel-choice': () => { desk.confirm=''; },
  'finish-choice': () => {
    const choice = desk.confirm;
    desk.confirm='';
    if (choice==='session') actions.perm('i1:session');
    else if (choice==='abort') actions.revise('i6:abort');
    else actions['stop-run'](choice);
  },
  'copy-command': async () => {
    try {
      await navigator.clipboard.writeText(INBOX.find(i=>i.kind==='perm').cmd);
      toast('命令已复制','仅复制文本，未执行命令。');
    } catch { toast('无法访问剪贴板','请选中命令后手动复制。'); }
  },
};
document.addEventListener('keydown', e => {
  if (desk.confirm) { e.stopImmediatePropagation(); return; }
  if (state.surface!=='inbox' || state.palette.open || state.firstRun || state.dropDialog || state.reviewFull ||
    e.target.closest('input,textarea,select,[contenteditable]') || e.ctrlKey || e.metaKey || e.altKey) return;
  const key = e.key;
  if (!['ArrowLeft','ArrowRight','ArrowDown','ArrowUp'].includes(key)) return;
  e.preventDefault();
  if (key==='ArrowLeft' || key==='ArrowRight') switchVariant(key==='ArrowLeft'?-1:1);
  else { moveItem(key==='ArrowDown'?1:-1); desk.reveal=true; }
  render();
  document.querySelector('.ticket[aria-pressed=true]')?.focus({preventScroll:true});
},true);


function renderStart(room) {
  return `<section class="start">
    ${logo}
    <h2>${room?'这次圆桌要讨论什么？':'想把什么任务交给团队？'}</h2>
    <p>${room?'规划者、架构师和安全评审员将参与讨论。提炼需求卡后，可转交给新的规划线程。':'描述目标、可修改的范围和验收方式。先审阅执行计划，批准后再动文件。'}</p>
    ${action(icon(room?'room':'plan')+(room?'讨论归一化方案':'试用渲染管线重构示例')+icon('arrow'),'fill-example',room?'room':'task')}
    <p class="muted" style="font-size:13px">原型演示使用预设回复，不会调用本地引擎。</p>
  </section>`;
}
