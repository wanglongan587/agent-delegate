/* agent-delegate ·「在场 Presence」交互原型 v3
   v3 依据 06-REVIEW-ROUND-2 修正：
   - 侧栏证据台只做摘要与跳转，diff 与 hunk 决定只在「全宽审阅」里（不再有第二个审阅面）
   - 合入 gate：冲突 + 全部 hunk 已决定 + 批量接受需显式确认；回执只说真话
   - 全宽审阅有作用域守卫；历史计划卡跟随计划状态；合入后状态刷新
   - 数字同源（全部来自 FILES 的 hunk）；toast 纯文本
   - 圆桌「下一位」由 transcript 推导；理由可完整阅读
   - 系统日志改为停靠面板（可搜索 / 过滤 / 复制，不遮挡内容）
   - 信任档改 radio 组；引擎只留两条后果 chip；首启文案与收件箱类型集合一致 */

const { ICONS, STATUS, AGENTS, TRUST, ENGINES, PLAN, FILES, THREADS, RUNNING, INBOX, RULES, SKILLS } = window.AD;

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const icon = (name, cls = '') => `<span class="ic ${cls}" aria-hidden="true">${ICONS[name] ?? ''}</span>`;
const mark = (state) => `<span class="mark mark--${state}" title="${({ run: '进行中', done: '已完成', attend: '需要你', idle: '空闲' })[state]}" aria-label="${({ run: '进行中', done: '已完成', attend: '需要你', idle: '空闲' })[state]}"></span>`;
const mono = (id) => `<span class="badge-mono">${AGENTS[id].mono}</span>`;
const diffnum = (add, del) => `<span class="diffnum"><span class="add">+${add}</span> <span class="del">−${del}</span></span>`;
const plainDiff = (add, del) => `+${add} −${del}`;
const st = (k) => STATUS[k].word;

const state = {
  surface: 'inbox',
  threadId: 't1',
  evidenceOpen: false,
  evTab: 'changes',
  scope: 'plan',
  reviewFull: false,
  diffMode: 'unified',
  fileFilter: '',
  settingsTab: 'engines',
  rosterSel: 'mp',
  theme: 'light',
  drawer: false,
  firstRun: false,
  firstRunFound: false,
  away: false,
  briefDismissed: false,
  folds: {},
  planDockOpen: false,
  delivery: 'pending', // pending | merged | dropped
  merged: false,
  conflictResolved: false,
  forceMerge: false,
  bulkAccepted: false,
  mergeDialog: false,
  dropDialog: false,
  inbox: JSON.parse(JSON.stringify(INBOX)),
  files: JSON.parse(JSON.stringify(FILES)),
  composer: '',
  queue: [],
  live: null,
  room: { card: null, handed: false, pickOpen: false, picked: null },
  palette: { open: false, q: '', idx: 0, recent: [] },
  syslog: { open: false, q: '', kind: 'all' },
  toasts: [],
  ruleEdit: null,
  rules: JSON.parse(JSON.stringify(RULES)),
  deliverySeen: false,
  newThread: null,
  newRoom: null,
  scrollBottom: false,
};

/* ---------- 计算（唯一数字来源） ---------- */
function hunkStats(h) {
  return { add: h.lines.filter((l) => l[0] === 'add').length, del: h.lines.filter((l) => l[0] === 'del').length };
}
function fileStats(f) {
  return f.hunks.reduce((a, h) => { const s = hunkStats(h); return { add: a.add + s.add, del: a.del + s.del }; }, { add: 0, del: 0 });
}
function fileState(f) {
  const s = f.hunks.map((h) => h.state);
  if (s.every((x) => x === 'accepted')) return 'accepted';
  if (s.every((x) => x === 'rejected')) return 'rejected';
  if (s.some((x) => x !== 'pending')) return 'partial';
  return 'pending';
}
function totals() {
  let add = 0, del = 0, accepted = 0, rejected = 0, pending = 0, all = 0;
  for (const f of Object.values(state.files)) {
    for (const h of f.hunks) {
      all += 1;
      const s = hunkStats(h);
      if (h.state === 'rejected') { rejected += 1; continue; }
      add += s.add; del += s.del;
      if (h.state === 'accepted') accepted += 1; else pending += 1;
    }
  }
  return { add, del, accepted, rejected, pending, all };
}
function inboxOpen() { return state.inbox.filter((i) => !i.resolved); }
function threadPresence(t) {
  if (t.kind === 'room') return 'running';
  if (t.id === 't1') return state.merged ? 'done' : 'needs_you';
  if (t.id === 't2') return 'needs_you';
  if (t.id === 't4') return 'needs_you';
  return t.presence ?? 'done';
}
function planGate() {
  const tt = totals();
  if (state.delivery === 'merged') return { ok: false, why: '已合入 main' };
  if (state.delivery === 'dropped') return { ok: false, why: '已放弃这次交付' };
  if (PLAN.status !== 'ready_to_merge') return { ok: false, why: `计划${st('await_approval')}` };
  if (!state.conflictResolved) return { ok: false, why: '与 main 有冲突，先解冲突' };
  if (tt.pending > 0) return { ok: false, why: `还有 ${tt.pending} 个 hunk 未决定` };
  if (PLAN.verifyFailed && !state.forceMerge) return { ok: false, why: '1 个子任务验证失败' };
  if (state.bulkAccepted && !state.bulkAck) return { ok: false, why: '有批量接受的 hunk，需要你确认' };
  return { ok: true, why: '' };
}
function nextSpeaker(room) {
  if (state.room.picked) return { agent: state.room.picked, why: `你点名了 ${AGENTS[state.room.picked].name}` };
  if (room.speeches.length === 0) return { agent: room.members[0], why: '房间刚创建，由主规划者先开场' };
  const last = room.speeches[room.speeches.length - 1];
  // 「未回应」是真的推导：某条反驳之后，被反驳的人是否又发过言
  const unanswered = [];
  room.speeches.forEach((sp, i) => {
    if (!sp.rebut) return;
    const replied = room.speeches.slice(i + 1).some((later) => later.agent === sp.rebut);
    if (!replied) unanswered.push({ by: sp.agent, target: sp.rebut, index: i });
  });
  const candidates = room.members.filter((m) => m !== last.agent);
  const pick = unanswered.find((u) => candidates.includes(u.target));
  const agent = pick ? pick.target : candidates[0];
  const why = pick
    ? `${AGENTS[pick.by].name} 反驳了 ${AGENTS[agent].name}，此后 ${AGENTS[agent].name} 还没有回应`
    : `房间里没有未回应的反驳，轮到 ${AGENTS[agent].name} 补充`;
  return { agent, why };
}

/* ---------- 侧栏 ---------- */
function renderSidebar() {
  const open = inboxOpen();
  const surfaces = [
    ['inbox', '收件箱', 'inbox', open.length ? `<span class="attend-count">${open.length}</span>` : ''],
    ['thread', '线程', 'thread', `<span class="count">${Object.values(THREADS).filter((t) => t.kind === 'planner').length}</span>`],
    ['room', '圆桌', 'room', `<span class="count">${Object.values(THREADS).filter((t) => t.kind === 'room').length}</span>`],
    ['assets', '记忆与规则', 'assets', ''],
  ];
  const threads = Object.values(THREADS);
  return `
  <aside class="sidebar" aria-label="主导航">
    <div class="brand">
      <span class="brand-mark">AD</span>
      <span class="col"><span class="brand-name">agent-delegate</span><span class="brand-sub">本地优先 · 多智能体指挥台</span></span>
    </div>
    <div class="sidebar-search">
      <button class="search-btn" data-act="palette">${icon('search')}<span>搜索线程、文件、动作</span><span class="kbd">⌘K</span></button>
    </div>
    <nav class="surfaces" aria-label="工作面">
      ${surfaces.map(([id, label, ic, right]) => `
        <button class="surface-btn" data-act="surface" data-arg="${id}" ${state.surface === id ? 'aria-current="page"' : ''}>${icon(ic)}<span>${label}</span>${right}</button>`).join('')}
    </nav>
    <div class="sidebar-section"><span>工作区</span></div>
    <div class="tree">
      <div class="tree-group">
        <div class="tree-group-head">${icon('folder')}<span>repo</span><span class="muted mono" style="margin-left:auto">main</span></div>
        ${threads.map((t) => {
          const cur = state.threadId === t.id && (state.surface === 'thread' || state.surface === 'room');
          const p = threadPresence(t);
          return `<button class="tree-item" data-act="open" data-arg="${t.id}" ${cur ? 'aria-current="true"' : ''}>
            ${mark(p === 'running' ? 'run' : p === 'needs_you' ? 'attend' : 'done')}
            <span class="title">${esc(t.title)}</span>
            <span class="meta">${t.kind === 'room' ? '圆桌' : ''}</span>
          </button>`;
        }).join('')}
      </div>
    </div>
    <div class="sidebar-footer">
      <button class="btn btn--ghost btn--sm" data-act="surface" data-arg="settings">${icon('settings')}设置</button>
      <button class="engine-pill" data-act="surface" data-arg="settings">${icon('check')}<span class="mono">4/4</span><span>引擎可用</span></button>
    </div>
    <div class="trust-foot">本地运行 · 零云端上传</div>
  </aside>`;
}

/* ---------- 收件箱 ---------- */
function renderInbox() {
  const items = inboxOpen();
  const blocking = items.filter((i) => i.blocking);
  const later = items.filter((i) => !i.blocking);
  const tt = totals();
  const card = (i) => {
    if (i.kind === 'perm') {
      return `<article class="inbox-card" data-kind="perm">
        <div class="inbox-head">${mark('attend')}<strong>${esc(i.title)}</strong><span class="meta">${mono(i.agent)} ${esc(AGENTS[i.agent].name)} · ${esc(i.ago)}</span></div>
        <div class="inbox-body">
          <div class="kv"><span>做什么</span><b>${esc(i.what)}</b></div>
          <div class="why"><div><b>为什么被拦：</b>${esc(i.why)}</div><div><b>影响范围：</b>${esc(i.impact)}</div></div>
          <div class="cmd">$ ${esc(i.cmd)}</div>
          <div class="note">所属计划「登录跳转修复」已批准，正在执行中。</div>
        </div>
        <div class="inbox-foot">
          <button class="btn btn--sm btn--danger" data-act="perm" data-arg="${i.id}:deny">拒绝</button>
          <button class="btn btn--sm btn--primary" data-act="perm" data-arg="${i.id}:once">仅允许本次</button>
          <button class="btn btn--sm" data-act="perm" data-arg="${i.id}:session">本会话允许<small>（后续同类不再问）</small></button>
          <span class="spacer"></span>
          <button class="btn btn--sm btn--ghost" data-act="open" data-arg="${i.thread}">看上下文</button>
        </div>
      </article>`;
    }
    if (i.kind === 'perm-auto') {
      return `<article class="inbox-card inbox-card--later" data-kind="perm-auto">
        <div class="inbox-head">${mark('idle')}<strong>${esc(i.title)}</strong><span class="meta">${mono(i.agent)} ${esc(AGENTS[i.agent].name)} · ${esc(i.ago)}</span></div>
        <div class="inbox-body">
          <div class="kv"><span>发生了什么</span><b>${esc(i.what)}</b></div>
          <div class="note"><b>为什么没有问你：</b>Pi Coding Agent 不支持挂起等你裁决（启动期收口）。越界改动已放行，<b>只能在验收时由你发现</b>。</div>
          <div class="note">影响范围：${esc(i.impact)}</div>
        </div>
        <div class="inbox-foot">
          <button class="btn btn--sm" data-act="open" data-arg="${i.thread}">去验收时看这个文件</button>
          <span class="spacer"></span>
          <button class="btn btn--sm btn--ghost" data-act="later" data-arg="${i.id}">知道了</button>
        </div>
      </article>`;
    }
    if (i.kind === 'plan') {
      return `<article class="inbox-card" data-kind="plan">
        <div class="inbox-head">${mark('attend')}<strong>${esc(i.title)}</strong><span class="meta">${mono(i.agent)} ${esc(AGENTS[i.agent].name)} · ${esc(i.ago)}</span></div>
        <div class="inbox-body">
          <div class="secondary">${esc(i.summary)}</div>
          <div class="plan-mini">
            ${i.steps.map((s) => `<div class="plan-mini-row">${mono(s.owner)}<span>${esc(s.name)}</span><span class="mono muted">${esc(s.allow)}</span><span class="mono muted">${esc(s.verify)}</span></div>`).join('')}
          </div>
          <div class="note">批准后才会创建 worktree、才会动文件。两个子任务的允许路径不重叠（已校验）。</div>
        </div>
        <div class="inbox-foot">
          <button class="btn btn--sm btn--primary" data-act="approve" data-arg="${i.id}">批准执行</button>
          <button class="btn btn--sm" data-act="plan-adjust" data-arg="${i.id}">要求调整</button>
          <span class="spacer"></span>
          <button class="btn btn--sm btn--ghost" data-act="open" data-arg="${i.thread}">看完整计划</button>
        </div>
      </article>`;
    }
    if (i.kind === 'revising') {
      return `<article class="inbox-card" data-kind="revising">
        <div class="inbox-head">${mark('attend')}<strong>${esc(i.title)}</strong><span class="meta">${mono(i.agent)} ${esc(AGENTS[i.agent].name)} · ${esc(i.ago)}</span></div>
        <div class="inbox-body"><div class="secondary">${esc(i.detail)}</div></div>
        <div class="inbox-foot">
          <button class="btn btn--sm btn--primary" data-act="revise" data-arg="${i.id}:approve">批准修订</button>
          <button class="btn btn--sm" data-act="revise" data-arg="${i.id}:view">看修订 diff</button>
          <button class="btn btn--sm btn--danger" data-act="revise" data-arg="${i.id}:abort">中止计划</button>
        </div>
      </article>`;
    }
    if (i.kind === 'delivery') {
      const gate = planGate();
      return `<article class="inbox-card" data-kind="delivery">
        <div class="inbox-head">${mark('attend')}<strong>${esc(i.title)}</strong><span class="meta">${esc(i.ago)} · 本次共叫你 ${i.called} 次</span></div>
        <div class="inbox-body">
          <div class="evidence3">
            <span class="e3"><b>改动</b>${diffnum(tt.add, tt.del)}</span>
            <span class="e3"><b>子任务</b>${esc(i.subtasks)}</span>
            <span class="e3"><b>验证</b><span class="mono">${esc(i.verify)}</span></span>
          </div>
          <div class="fail-line">${icon('warn')}<span>1 个子任务验证失败；main 已前进 3 个 commit，有冲突。</span></div>
        </div>
        <div class="inbox-foot">
          <button class="btn btn--sm btn--verify" data-act="review-full">${icon('expand')}全宽审阅</button>
          <button class="btn btn--sm" data-act="merge-open" disabled title="进全宽审阅才能合入">合入 main…</button>
          <span class="gate-why">合入必须进全宽审阅（${gate.why}）</span>
          <span class="spacer"></span>
          <button class="btn btn--sm btn--ghost" data-act="open" data-arg="${i.thread}">看线程</button>
        </div>
      </article>`;
    }
    if (i.kind === 'conflict') {
      return `<article class="inbox-card" data-kind="conflict">
        <div class="inbox-head">${mark('attend')}<strong>${esc(i.title)}</strong><span class="meta">${esc(i.ago)}</span></div>
        <div class="inbox-body"><div class="secondary">${esc(i.detail)}</div><div class="note">冲突必须先解决，合入按钮在此之前不可用。</div></div>
        <div class="inbox-foot">
          <button class="btn btn--sm btn--primary" data-act="conflict" data-arg="${i.id}:agent">让 agent 解冲突</button>
          <button class="btn btn--sm" data-act="conflict" data-arg="${i.id}:view">看冲突</button>
          <button class="btn btn--sm btn--danger" data-act="drop-open" data-arg="${i.id}">放弃这次交付</button>
        </div>
      </article>`;
    }
    return `<article class="inbox-card inbox-card--later" data-kind="stalled">
      <div class="inbox-head">${mark('idle')}<strong>${esc(i.title)}</strong><span class="meta">${esc(i.ago)} · 可以先不管</span></div>
      <div class="inbox-foot">
        <button class="btn btn--sm" data-act="steer" data-arg="${i.id}">插话</button>
        <button class="btn btn--sm" data-act="stop-run" data-arg="${i.id}">停止</button>
        <span class="spacer"></span>
        <button class="btn btn--sm btn--ghost" data-act="later" data-arg="${i.id}">稍后</button>
      </div>
    </article>`;
  };

  return `
  <div class="page-head">
    <button class="btn btn--sm btn--icon btn--ghost" data-act="drawer" aria-label="打开导航">${icon('menu')}</button>
    <div class="crumbs"><span class="current">收件箱</span></div>
    <div class="head-actions">
      <button class="btn btn--sm" data-act="new-thread">${icon('plus')}新对话 <span class="kbd">⌘N</span></button>
      <button class="btn btn--sm" data-act="new-room">${icon('room')}新圆桌</button>
      <button class="btn btn--sm btn--icon btn--ghost" data-act="theme" title="切换主题" aria-label="切换主题">${icon(state.theme === 'dark' ? 'sun' : 'moon')}</button>
    </div>
  </div>
  <div class="stage-scroll">
    <div class="inbox">
      ${state.away && !state.briefDismissed ? `
      <section class="brief">
        <div class="row-between"><strong>你离开的 42 分钟里</strong><button class="btn btn--ghost btn--sm" data-act="brief-dismiss">知道了</button></div>
        <div class="line">
          <span>${mark('done')}1 个计划执行完</span>
          <span>${mark('attend')}${blocking.length} 件事在等你</span>
          <span>${mark('idle')}1 个 agent 无进展</span>
        </div>
      </section>` : ''}

      ${items.length ? `
      <section class="section">
        <div class="section-head"><h2>需要你</h2><span class="hint">只有这里会打断你 · 按"能不能不管"排序</span></div>
        <div class="inbox-list">${blocking.map(card).join('')}</div>
      </section>
      ${later.length ? `<section class="section"><div class="section-head"><h2>可以先不管</h2></div><div class="inbox-list">${later.map(card).join('')}</div></section>` : ''}
      ` : `
      <section class="empty-inbox">
        <div class="empty-mark">${mark('done')}</div>
        <h2>没有需要你的事</h2>
        <p>你会在这些时候被叫到：<b>计划要批准</b>、<b>计划需修订</b>、<b>操作越出边界</b>、<b>交付要验收</b>、<b>main 有冲突</b>、<b>agent 卡住</b>。其余时间不用盯着。</p>
        <div class="row" style="justify-content:center;gap:8px">
          <button class="btn btn--primary" data-act="open" data-arg="t1">继续上次的线程</button>
          <button class="btn" data-act="new-room">开一个圆桌</button>
        </div>
      </section>`}

      <section class="section">
        <div class="section-head"><h2>正在跑</h2><span class="hint">${RUNNING.length} 个 · 做完会告诉你</span></div>
        <div class="run-strip">
          ${RUNNING.map((r) => `<div class="run-row ${r.stalled ? 'run-row--stalled' : ''}">
            ${mark(r.stalled ? 'idle' : 'run')}${mono(r.agent)}
            <span class="name">${esc(AGENTS[r.agent].name)}</span>
            <span class="verb">${esc(r.verb)}</span>
            <span class="muted">· ${esc(r.thread)}</span>
            <span class="mono muted">${r.elapsed >= 60 ? `${Math.round(r.elapsed / 60)}m` : `${r.elapsed}s`}</span>
            <span class="spacer"></span>
            <button class="btn btn--sm btn--ghost" data-act="steer" data-arg="${r.id}">插话</button>
            <button class="btn btn--sm btn--ghost" data-act="stop-run" data-arg="${r.id}">停止</button>
          </div>`).join('')}
        </div>
      </section>
    </div>
  </div>`;
}

/* ---------- 首启 ---------- */
function renderFirstRun() {
  return `<div class="firstrun">
    <div class="firstrun-card">
      <div class="brand-mark" style="width:34px;height:34px;font-size:15px">AD</div>
      <h1>把一个项目交给你的 AI 团队</h1>
      <ul class="promises">
        <li>${icon('shield')}<div><b>本地优先</b>文件不出你的机器，额度用你自己已订阅的 CLI。</div></li>
        <li>${icon('plan')}<div><b>先计划后动手</b>规划者拆任务、声明允许路径，你批准后才创建工作树。</div></li>
        <li>${icon('inbox')}<div><b>只在这些时候叫你</b>计划要批准、计划需修订、操作越出边界、交付要验收、main 有冲突、agent 卡住。</div></li>
      </ul>
      <div class="row" style="gap:10px">
        <button class="btn btn--primary" data-act="firstrun-pick">${icon('folder')}选择项目文件夹</button>
        <button class="btn btn--ghost" data-act="firstrun-paste">或粘贴路径</button>
      </div>
      ${state.firstRunFound ? `<div class="firstrun-found">
        <div class="found-list">
          <div>${icon('check')}<span>git 仓库 · main 分支</span></div>
          <div>${icon('check')}<span>AGENTS.md（将作为规则注入）</span></div>
          <div>${icon('check')}<span>3 个本机技能可导入</span></div>
          <div>${icon('check')}<span>发现 4 个 CLI（均已登录，可接受新任务）</span></div>
        </div>
        <div class="intent-grid" style="margin-top:14px">
          <button class="intent" data-act="firstrun-intent" data-arg="review">${icon('room')}<span class="t">让团队评审一个方案</span><span class="d">开一个圆桌，正反双方各说三条。</span></button>
          <button class="intent" data-act="firstrun-intent" data-arg="plan">${icon('plan')}<span class="t">把改动拆成并行任务</span><span class="d">规划者出 DAG，你批准后自动派工。</span></button>
          <button class="intent" data-act="firstrun-intent" data-arg="ask">${icon('thread')}<span class="t">问一个问题</span><span class="d">只读探查，不动你的文件。</span></button>
        </div>
      </div>` : ''}
    </div>
  </div>`;
}

/* ---------- 线程 ---------- */
function hl(code) {
  const re = /(\/\/[^\n]*)|('[^']*'|"[^"]*"|`[^`]*`)|\b(export|function|return|import|from|test|const|assert|deepEqual|replace|split)\b/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(code)) !== null) {
    out += esc(code.slice(last, m.index));
    if (m[1]) out += `<span class="tok-com">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="tok-str">${esc(m[2])}</span>`;
    else out += `<span class="tok-kw">${esc(m[3])}</span>`;
    last = re.lastIndex;
  }
  return out + esc(code.slice(last));
}
function renderProse(blocks) {
  return `<div class="prose">${blocks.map((b) => {
    if (b.startsWith('h3:')) return `<h3>${esc(b.slice(3))}</h3>`;
    if (b === 'table') {
      return `<div class="table-wrap"><table>
        <thead><tr><th>位置</th><th>行为</th><th>影响</th></tr></thead>
        <tbody>
          <tr><td><span class="cite">‹/› parser.ts (line 2)</span></td><td><code>split("\\n")</code> 后立刻 <code>trimEnd()</code></td><td>行尾空白丢失，Diff 无法保真</td></tr>
          <tr><td><span class="cite">‹/› render.ts (line 2)</span></td><td><code>join("\\n")</code> 未补回换行</td><td>末行无换行符，Git 报 No newline</td></tr>
        </tbody></table></div>`;
    }
    return `<p>${b.startsWith('p:') ? b.slice(2) : b}</p>`;
  }).join('')}</div>`;
}

function renderPlanCard(kind, thread) {
  const approved = kind === 'plan-approved' || state.planApproved || thread.planApproved;
  const title = kind === 'plan-proposed' ? PLAN.title : kind === 'plan-approved' ? '登录跳转修复' : '依赖升级';
  const steps = kind === 'plan-proposed' ? PLAN.steps
    : kind === 'plan-approved'
      ? [{ owner: 'cx', name: '加同源校验', allow: 'src/auth/redirect.ts' }, { owner: 'oc', name: '补回归用例', allow: 'src/auth/redirect.test.ts' }]
      : [{ owner: 'cx', name: '升级 vitest 到 3.x', allow: 'package.json · pnpm-lock.yaml' }, { owner: 'oc', name: '改配置与 CI 缓存键', allow: 'vitest.config.ts · .github/workflows/ci.yml' }];
  const summary = kind === 'plan-proposed' ? PLAN.summary
    : kind === 'plan-approved' ? '给 redirect 的 next 参数加同源校验，并补一条回归用例。'
      : '把 vitest 升到 3.x，改两处配置，并跑一遍全量测试。';
  return `<div class="turn"><div class="card" style="padding:14px 16px;display:grid;gap:10px">
    <div class="row-between"><strong>执行计划：${esc(title)}</strong><span class="chip ${approved ? 'chip--add' : 'chip--attend'}">${approved ? '已批准' : st('await_approval')}</span></div>
    <div class="secondary">${esc(summary)}</div>
    <div class="col" style="gap:4px">
      ${steps.map((s) => `<div class="row" style="gap:8px">${mono(s.owner)}<span>${esc(s.name)}</span><span class="muted mono" style="margin-left:auto">${esc(s.allow)}</span></div>`).join('')}
    </div>
    <div class="row">
      ${approved
        ? `<span class="muted">已批准 · 子任务已派工</span>`
        : `<button class="btn btn--sm btn--primary" data-act="approve" data-arg="i2">批准执行</button>
           <button class="btn btn--sm" data-act="plan-adjust">要求调整</button>`}
      ${kind === 'plan-proposed' && thread.planId ? `<button class="btn btn--sm btn--verify" data-act="review-full" style="margin-left:auto">全宽审阅</button>` : ''}
    </div>
  </div></div>`;
}

function renderTurn(t, idx, thread) {
  if (t.role === 'user') {
    return `<div class="turn turn--user">
      <div class="user-bubble">${esc(t.text)}</div>
      <div class="intent-chips">${t.chips.map((c) => `<span class="chip">${esc(c)}</span>`).join('')}</div>
    </div>`;
  }
  const a = AGENTS[t.agent];
  if (t.system === 'plan-proposed' || t.system === 'plan-approval' || t.system === 'plan-approved') return renderPlanCard(t.system, thread);
  if (t.system === 'delivery') {
    const tt = totals();
    if (state.delivery === 'merged') {
      return `<div class="turn"><div class="receipt">
        ${icon('check')}<span class="mono">main ← integration/plan_7f3a</span>
        <span>· ${tt.accepted} hunk 合入${tt.rejected ? ` · ${tt.rejected} 拒绝` : ''} · ${plainDiff(tt.add, tt.del)} · merge commit</span>
      </div></div>`;
    }
    if (state.delivery === 'dropped') {
      return `<div class="turn"><div class="receipt receipt--dropped">
        ${icon('x')}<span class="mono">integration/plan_7f3a 已删除</span>
        <span>· 3 个子任务的改动已丢弃 · main 未被改动</span>
        <span class="muted">· 不可恢复（除非让 agent 重做）</span>
      </div></div>`;
    }
    const gate = planGate();
    const ceremony = state.deliverySeen ? '' : ' ceremony';
    return `<div class="turn"><div class="delivery-card${ceremony}">
      <div class="head">${mark('attend')}<span class="title">${esc(PLAN.title)}</span><span class="chip chip--attend">${st('ready_to_merge')}</span><span class="totals">${diffnum(tt.add, tt.del)}</span></div>
      <div class="subtask-chips">
        ${PLAN.steps.map((s, i) => `<span class="subtask-chip ${s.state === 'failed' ? 'is-failed' : ''}" style="--i:${i}"><span class="tick">${s.state === 'failed' ? icon('x') : icon('check')}</span>${esc(s.name)}${s.fail ? `<em>${esc(s.fail)}</em>` : ''}</span>`).join('')}
      </div>
      <div class="verify verify--fail">${icon('warn')}<span>${esc(PLAN.verify)}</span></div>
      <div class="fail-actions">
        <button class="btn btn--sm" data-act="rerun">重跑验证</button>
        <button class="btn btn--sm" data-act="reassign">换人重跑</button>
        <button class="btn btn--sm btn--ghost" data-act="ev-tab" data-arg="terminal">看终端</button>
        <label class="row muted" style="gap:6px;margin-left:auto"><input type="checkbox" data-act="force-merge" ${state.forceMerge ? 'checked' : ''} />我知道测试没过，仍要合入</label>
      </div>
      <div class="foot">
        <button class="btn btn--verify" data-act="review-full">${icon('expand')}全宽审阅</button>
        <button class="btn ${gate.ok ? 'btn--verify' : ''}" data-act="merge-open" ${gate.ok ? '' : 'disabled'} title="${gate.ok ? '' : gate.why}">合入 main…</button>
        <span class="gate-why">${gate.ok ? '' : `不能合入：${gate.why}`}</span>
      </div>
      <div class="note">合入 = 在 main 上生成 1 个 merge commit。<b>合入前</b>可按 hunk 接受/拒绝（部分合入）；<b>合入后</b>只能整批 <span class="mono">git revert -m 1</span>，不能单独撤掉某个子任务。</div>
    </div></div>`;
  }
  const foldId = `f${thread.id}${idx}`;
  const open = state.folds[foldId] === true;
  const live = t.live;
  return `<div class="turn">
    <div class="row" style="gap:8px">${mono(t.agent)}<span class="muted">${esc(a.name)}</span></div>
    <button class="progress-row" data-act="fold" data-arg="${foldId}" aria-expanded="${open}">
      ${icon('chev', 'chev')}<span>${esc(live ? t.progress.running : t.progress.done)}</span>${live ? `<span class="timer" id="live-timer">${t.elapsed ?? 0}s</span>` : ''}
    </button>
    <div class="fold" data-open="${open}"><div>
      <div class="tool-list">
        ${t.progress.tools.map(([name, args, s, out]) => `<div class="tool-item"><span class="name">${esc(name)}</span><span class="args">${esc(args)}</span><span class="state ${s}">${esc(out)}</span></div>`).join('')}
      </div>
    </div></div>
    ${t.prose ? renderProse(t.prose) : ''}
    ${(t.files ?? []).map((p) => {
      const fs = fileStats(state.files[p]);
      return `<div class="filecard">${icon('file')}<span class="path">${esc(p)}</span>${diffnum(fs.add, fs.del)}
        <span class="actions"><button class="btn btn--sm" data-act="review-full">审阅</button></span></div>`;
    }).join('')}
  </div>`;
}

function renderPlanDock(thread) {
  if (!thread.planId || state.merged) return '';
  const done = PLAN.steps.filter((s) => s.state === 'done').length;
  const failed = PLAN.steps.filter((s) => s.state === 'failed').length;
  return `<div class="plan-dock" aria-label="计划停靠条">
    <div class="plan-dock-head">
      ${icon('plan')}<span class="title">${esc(PLAN.title)}</span>
      <span class="chip ${failed ? 'chip--del' : 'chip--add'} mono">${done}/${PLAN.steps.length} 完成${failed ? ` · ${failed} 失败` : ''}</span>
      <span class="muted mono">· ${st('ready_to_merge')}</span>
      <span class="spacer"></span>
      <button class="btn btn--sm btn--ghost" data-act="review-full">全宽审阅</button>
      <button class="btn btn--sm btn--ghost" data-act="plan-toggle">${state.planDockOpen ? '收起' : '展开'}</button>
    </div>
    <div class="fold" data-open="${state.planDockOpen}"><div>
      <div class="plan-steps">
        ${PLAN.steps.map((s) => `<div class="plan-step" data-state="${s.state}">
          <span class="tick">${s.state === 'done' ? icon('check') : s.state === 'failed' ? icon('x') : ''}</span>
          ${mono(s.owner)}<span class="name">${esc(s.name)}</span><span class="meta">${esc(s.allow)} · ${esc(s.dur)}</span>
        </div>`).join('')}
      </div>
    </div></div>
  </div>`;
}

function renderComposer(kind) {
  const running = state.live !== null;
  return `
  ${state.queue.length ? `<div class="queue-strip">${icon('clock')}<span>已排队 ${state.queue.length} 条：${esc(state.queue[0])}</span><span class="spacer" style="flex:1"></span><span class="kbd">⌘Enter</span><span>立即插话</span></div>` : ''}
  <div class="composer">
    <div class="composer-chips">
      <button class="chip chip--button" data-act="noop" title="执行位置">${icon('branch')}worktree · main</button>
      <button class="chip chip--button" data-act="noop" title="谁在干活">${mono('mp')}Main Planner</button>
      <button class="chip chip--button" data-act="noop" title="模型与推理强度">Claude Code · sonnet-4.5 · medium</button>
      <button class="chip chip--button" data-act="noop" title="边界">${icon('shield')}边界：${TRUST.ask.label}</button>
    </div>
    <textarea id="composer" placeholder="描述你要的结果，或贴一个报错…" aria-label="消息输入框">${esc(state.composer)}</textarea>
    <div class="composer-foot">
      <button class="btn btn--sm btn--ghost" data-act="noop">@</button>
      <button class="btn btn--sm btn--ghost" data-act="noop">/</button>
      <button class="btn btn--sm btn--ghost" data-act="noop">${icon('plus')}附件</button>
      <span class="spacer"></span>
      <span class="hint">${running ? 'Enter 排队 · ⌘Enter 插话' : 'Enter 发送'}</span>
      <button class="send-btn" data-act="${running ? 'stop' : 'send'}" data-mode="${running ? 'stop' : 'send'}" title="${running ? '停止' : '发送'}" aria-label="${running ? '停止' : '发送'}">${icon(running ? 'stop' : 'send')}</button>
    </div>
  </div>`;
}

function renderSyslogDock() {
  if (!state.syslog.open) return '';
  const rows = [
    ['18:02:11', 'planner', 'wakeup · trigger=user_message'],
    ['18:02:12', 'mcp', 'list_roster_agents → ok (7 agents)'],
    ['18:02:13', 'mcp', 'propose_plan → ok (3 subtasks)'],
    ['18:02:19', 'worktree', 'create integration/plan_7f3a'],
    ['18:03:44', 'subtask', `st_parser merged (${plainDiff(fileStats(state.files['src/engine/parser.ts']).add, fileStats(state.files['src/engine/parser.ts']).del)})`],
    ['18:03:51', 'subtask', 'st_test merged · verify exit 1'],
    ['18:04:02', 'subtask', `st_docs merged (${plainDiff(fileStats(state.files['docs/ARCHITECTURE.md']).add, fileStats(state.files['docs/ARCHITECTURE.md']).del)})`],
    ['18:04:05', 'mcp', 'submit_final_delivery → 待你验收'],
    ['18:05:10', 'git', 'main ahead by 3 · conflict in src/engine/parser.ts'],
  ];
  const q = state.syslog.q.trim().toLowerCase();
  const filtered = rows.filter(([t, kind, msg]) => (state.syslog.kind === 'all' || kind === state.syslog.kind) && (!q || msg.toLowerCase().includes(q) || kind.includes(q)));
  return `<div class="syslog-dock" aria-label="系统日志">
    <div class="syslog-head">
      ${icon('terminal')}<strong>系统日志</strong><span class="muted">内部事件只在这里出现，不进对话流</span>
      <span class="spacer"></span>
      <input id="syslog-q" placeholder="搜索…" value="${esc(state.syslog.q)}" aria-label="搜索日志" />
      <select id="syslog-kind" aria-label="按类型过滤">
        ${['all', 'planner', 'mcp', 'worktree', 'subtask', 'git'].map((k) => `<option value="${k}" ${state.syslog.kind === k ? 'selected' : ''}>${k === 'all' ? '全部' : k}</option>`).join('')}
      </select>
      <button class="btn btn--sm btn--ghost" data-act="syslog-copy">${icon('copy')}复制全部</button>
      <button class="btn btn--sm btn--icon btn--ghost" data-act="syslog-close" aria-label="关闭">${icon('close')}</button>
    </div>
    <div class="syslog-body">
      ${filtered.map(([t, kind, msg]) => `<div class="syslog-row"><span class="muted">${t}</span><span class="chip" style="height:20px">${kind}</span><span class="grow">${esc(msg)}</span></div>`).join('') || '<div class="muted">没有匹配的日志</div>'}
    </div>
  </div>`;
}

function renderThread(thread) {
  const p = threadPresence(thread);
  return `
  <div class="page-head">
    <button class="btn btn--sm btn--icon btn--ghost" data-act="drawer" aria-label="打开导航">${icon('menu')}</button>
    <div class="crumbs"><span>${esc(thread.workspace)}</span><span class="sep">/</span><span class="current">${esc(thread.title)}</span></div>
    ${mark(p === 'needs_you' ? 'attend' : p === 'running' ? 'run' : 'done')}
    <span class="chip ${p === 'needs_you' ? 'chip--attend' : ''}">${p === 'needs_you' ? st('needs_you') : p === 'running' ? st('running') : st('done')}</span>
    <div class="head-actions">
      <button class="btn btn--sm btn--icon btn--ghost" data-act="syslog" title="系统日志（内部事件，不进对话流）" aria-label="系统日志">${icon('terminal')}</button>
      <button class="btn btn--sm btn--icon btn--ghost" data-act="noop" title="在编辑器打开工作目录" aria-label="在编辑器打开">${icon('ext')}</button>
      <button class="btn btn--sm ${state.evidenceOpen ? '' : 'btn--primary'}" data-act="ev-toggle">${icon('panel')}${state.evidenceOpen ? '收起证据台' : '证据台'} <span class="kbd">⌘\\</span></button>
    </div>
  </div>
  <div class="stage-scroll stage-scroll--center" id="stream-scroll">
    <div class="stream">
      ${thread.turns.map((t, i) => renderTurn(t, i, thread)).join('')}
      ${state.newThread && state.newThread.id === thread.id ? renderHandoffCard() : ''}
    </div>
  </div>
  ${renderPlanDock(thread)}
  ${renderSyslogDock()}
  <div class="composer-wrap">${renderComposer('thread')}</div>`;
}

function renderHandoffCard() {
  const c = state.newThread.card;
  return `<div class="turn"><div class="card" style="padding:16px;display:grid;gap:10px">
    <div class="row-between"><strong>需求卡（来自圆桌「架构红蓝评审」）</strong><span class="chip">交接单</span></div>
    <div class="kv"><span>背景目标</span><b>${esc(c.bg)}</b></div>
    <div class="kv"><span>已敲定</span><b>${esc(c.decisions)}</b></div>
    <div class="kv"><span>排除范围</span><b>${esc(c.out)}</b></div>
    <div class="kv"><span>未决</span><b>${esc(c.unresolved)}</b></div>
    <div class="kv"><span>相关路径</span><b class="mono">${esc(c.paths)}</b></div>
    <div class="row"><button class="btn btn--sm btn--ghost" data-act="back-to-room">${icon('room')}回到圆桌原发言</button></div>
    <div class="note">这是一条干净的规划频道：只有这张卡，没有历史消息。</div>
  </div></div>`;
}

/* ---------- 圆桌 ---------- */
function renderRoom(room) {
  const next = nextSpeaker(room);
  const nextAgent = AGENTS[next.agent];
  return `
  <div class="page-head">
    <button class="btn btn--sm btn--icon btn--ghost" data-act="drawer" aria-label="打开导航">${icon('menu')}</button>
    <div class="crumbs"><span>${esc(room.workspace)}</span><span class="sep">/</span><span class="current">${esc(room.title)}</span></div>
    ${mark('run')}<span class="chip">${st('running')}</span>
    <div class="head-actions">
      <button class="btn btn--sm" data-act="req-card">${icon('card')}收敛提炼</button>
      <button class="btn btn--sm ${state.evidenceOpen ? '' : 'btn--primary'}" data-act="ev-toggle">${icon('panel')}${state.evidenceOpen ? '收起证据台' : '证据台'}</button>
    </div>
  </div>
  <div class="queue-bar">
    ${icon('spark')}<span class="q-label">下一位：</span>${mono(next.agent)}<span class="who">${esc(nextAgent.name)}</span>
    <span class="why">理由：${esc(next.why)}</span>
    <span class="spacer"></span>
    <button class="btn btn--sm btn--ghost" data-act="pick-open">点名</button>
  </div>
  ${state.room.pickOpen ? `<div class="pick-bar">
    <span>点名谁先说：</span>
    ${room.members.map((id) => `<button class="btn btn--sm" data-act="pick" data-arg="${id}">${mono(id)}${esc(AGENTS[id].name)}</button>`).join('')}
    <button class="btn btn--sm btn--ghost" data-act="pick-close">取消</button>
  </div>` : ''}
  <div class="stage-scroll stage-scroll--center" id="stream-scroll">
    <div class="stream room-stream">
      ${room.speeches.map((s) => {
        const a = AGENTS[s.agent];
        const evasive = s.text.startsWith('（未回应）');
        return `<div class="speech">
          ${mono(s.agent)}
          <div class="body">
            <div class="who-line">
              <span class="who">${esc(a.name)}</span>
              <span class="stance" data-stance="${s.stance}">${s.stance === 'pro' ? '正方' : s.stance === 'con' ? '反方' : '中立'}</span>
              <span class="muted">${esc(a.engine)}</span>
              ${s.rebut ? `<span class="rebut">反驳 ${esc(AGENTS[s.rebut].name)}</span>` : ''}
              ${evasive ? '<span class="chip">回避</span>' : ''}
            </div>
            <div class="text ${evasive ? 'text-evasive' : ''}">${esc(s.text)}</div>
          </div>
        </div>`;
      }).join('')}
      <div class="unresolved">${icon('warn')}<div><b>未决：</b>${esc(room.unresolved)}</div></div>
      ${state.room.card ? renderReqCard() : ''}
    </div>
  </div>
  <div class="composer-wrap">${renderComposer('room')}</div>`;
}

function renderReqCard() {
  const c = state.room.card;
  return `<div class="delivery-card">
    <div class="head">${icon('card')}<span class="title">需求卡：${esc(c.title)}</span><span class="chip">交接单</span></div>
    <div class="col" style="gap:6px">
      <div><b>背景目标</b>：${esc(c.bg)}</div>
      <div><b>已敲定决策</b>：${esc(c.decisions)}</div>
      <div><b>排除范围</b>：${esc(c.out)}</div>
      <div><b>未决</b>：${esc(c.unresolved)}</div>
      <div><b>相关路径</b>：<span class="mono">${esc(c.paths)}</span></div>
    </div>
    <div class="foot">
      <button class="btn btn--primary" data-act="req-handoff" ${state.room.handed ? 'disabled' : ''}>${state.room.handed ? '已转交' : '转交规划（新建干净频道）'}</button>
      <span class="note">转交会新建一条只带这张卡的规划频道，不会塞进已有线程。</span>
    </div>
  </div>`;
}

/* ---------- 记忆与规则 ---------- */
function renderAssets() {
  const editing = state.ruleEdit;
  return `
  <div class="page-head">
    <div class="crumbs"><span class="current">记忆与规则</span></div>
    <div class="head-actions"><button class="btn btn--sm" data-act="rule-new">${icon('plus')}新增一条</button></div>
  </div>
  <div class="stage-scroll">
    <div class="deck">
      <div class="col" style="gap:4px">
        <h1 style="font-size:var(--fs-title);margin:0">记忆与规则</h1>
        <p class="secondary" style="margin:0">改这里的任何一条，都会改变 agent 下一次的行为。全部是明文 Markdown，没有向量黑盒。</p>
      </div>
      <div class="rule-list">
        ${state.rules.map((r) => `<div class="rule ${r.enabled ? '' : 'rule--off'}">
          <div class="rule-main">
            ${editing === r.id ? `<textarea class="rule-edit" id="rule-edit">${esc(r.text)}</textarea>` : `<div class="rule-text">${esc(r.text)}</div>`}
            <div class="rule-meta">
              <span class="chip">${esc(r.source)}</span>
              ${r.usedBy.map((id) => mono(id)).join('')}
              ${r.enabled ? (r.injected ? '<span class="chip chip--on">' + icon('check') + '本轮已注入</span>' : '<span class="chip">本轮未注入</span>') : '<span class="chip">已停用</span>'}
              <span class="muted">最后修改：${esc(r.updatedAt)} · ${esc(r.updatedBy)} · 影响过 ${r.affected} 个回合</span>
            </div>
          </div>
          <div class="rule-actions">
            ${editing === r.id
              ? `<button class="btn btn--sm btn--primary" data-act="rule-save" data-arg="${r.id}">保存</button><button class="btn btn--sm btn--ghost" data-act="rule-cancel">取消</button>`
              : `<button class="btn btn--sm" data-act="rule-edit" data-arg="${r.id}">编辑</button>
                 <button class="btn btn--sm btn--ghost" data-act="rule-toggle" data-arg="${r.id}">${r.enabled ? '停用' : '启用'}</button>`}
          </div>
        </div>`).join('')}
      </div>
      <details class="card" style="padding:12px 14px">
        <summary class="muted">技能与 MCP（本轮只读，不做管理）</summary>
        <div class="asset-grid" style="padding-top:10px">
          ${SKILLS.map((s) => `<div class="asset-card"><div class="t">${esc(s.t)}</div><div class="d">${esc(s.d)}</div></div>`).join('')}
        </div>
      </details>
    </div>
  </div>`;
}

/* ---------- 设置 ---------- */
function renderSettings() {
  const tabs = [['engines', '引擎'], ['roster', '角色工坊'], ['general', '通用']];
  let body = '';
  if (state.settingsTab === 'engines') {
    body = `
      <h2>本地引擎</h2>
      <p class="lead">用你已经装好并登录的 CLI。只有"可接受新任务"的引擎会被派活。四个 CLI 的权限模型不同，边界能力也不同。</p>
      <div class="engine-grid">
        ${ENGINES.map((e) => `<div class="engine-card">
          <div class="top"><span class="badge-mono badge-mono--lg">${e.mono}</span><span class="name">${esc(e.name)}</span><span class="spacer" style="flex:1"></span>${icon('check')}</div>
          <div class="cap">${esc(e.cap)}</div>
          ${e.quota ? `<div class="quota"><div class="quota-bar"><i style="width:${Math.round(e.quota.used * 100)}%"></i></div><div class="label"><span>${esc(e.quota.label)}</span><span class="mono">已用 ${Math.round(e.quota.used * 100)}%</span></div></div>` : '<div class="muted" style="font-size:var(--fs-code)">该引擎不提供额度窗口</div>'}
          <div class="cap-chips"><span class="chip">${esc(e.canSuspend)}</span><span class="chip">${esc(e.onEscape)}</span></div>
          <details><summary>详情</summary><dl class="kv">
            <dt>版本</dt><dd>${esc(e.version)}</dd><dt>模型</dt><dd>${esc(e.models)}</dd>
            <dt>推理强度</dt><dd>${esc(e.effort)}</dd><dt>路径</dt><dd>${esc(e.path)}</dd><dt>备注</dt><dd>${esc(e.detail)}</dd>
          </dl></details>
        </div>`).join('')}
      </div>`;
  } else if (state.settingsTab === 'roster') {
    const a = AGENTS[state.rosterSel];
    body = `
      <h2>角色工坊</h2>
      <p class="lead">角色 = 人设（怎么说话、干什么）+ 备忘（事实性偏好）+ 引擎 + 技能 + 信任档 + 默认立场。</p>
      <div class="roster-layout">
        <div class="roster-list">
          ${Object.values(AGENTS).map((x) => `<button class="roster-card" data-act="roster" data-arg="${x.id}" ${state.rosterSel === x.id ? 'aria-current="true"' : ''}>
            ${mono(x.id)}<div><div class="name">${esc(x.name)}</div><div class="sub">${esc(x.engine)} · ${esc(x.model)}</div></div>
          </button>`).join('')}
        </div>
        <div class="roster-detail">
          <div class="field-row">
            <div class="field"><label>角色名称</label><input value="${esc(a.name)}" /></div>
            <div class="field"><label>绑定 CLI 引擎</label><select>${ENGINES.map((e) => `<option ${e.name === a.engine ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select></div>
          </div>
          <div class="field-row">
            <div class="field"><label>默认模型</label><input value="${esc(a.model)}" /></div>
            <div class="field"><label>推理强度</label><select>${['low', 'medium', 'high'].map((x) => `<option ${a.effort === x ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
          </div>
          <div class="field"><label>圆桌默认立场</label>
            <div class="segmented" style="justify-self:start">${[['pro', '正方'], ['con', '反方'], ['neutral', '中立']].map(([k, l]) => `<button data-act="stance" data-arg="${k}" aria-pressed="${a.stance === k}">${l}</button>`).join('')}</div>
          </div>
          <div class="field"><label>信任档位</label>
            <div class="trust-radios">
              ${Object.entries(TRUST).map(([k, v]) => `<label class="trust-radio ${a.trust === k ? 'is-on' : ''}">
                <input type="radio" name="trust" ${a.trust === k ? 'checked' : ''} data-act="trust" data-arg="${k}" />
                <span class="t">${v.label}</span><span class="e">${v.effect}</span><span class="w">${v.when}</span>
              </label>`).join('')}
            </div>
          </div>
          <div class="field"><label>人设（怎么说话、干什么）</label><textarea>${esc(a.persona)}</textarea></div>
          <div class="field"><label>备忘（事实性偏好，会注入每轮上下文）</label><input value="${esc(a.memo || '（无）')}" /></div>
          <div class="field"><label>技能</label><div class="row" style="flex-wrap:wrap;gap:6px">${SKILLS.map((s) => `<span class="chip ${a.skills.includes(s.t) ? 'chip--on' : ''}">${a.skills.includes(s.t) ? icon('check') : ''}${esc(s.t)}</span>`).join('')}</div></div>
        </div>
      </div>`;
  } else {
    body = `<h2>通用</h2><p class="lead">低频设置放这里，不占首屏。</p>
      <div class="card" style="padding:14px 16px;display:grid;gap:12px">
        <div class="row-between"><span>主题</span><div class="segmented"><button data-act="theme-set" data-arg="light" aria-pressed="${state.theme === 'light'}">浅色</button><button data-act="theme-set" data-arg="dark" aria-pressed="${state.theme === 'dark'}">深色</button></div></div>
        <div class="row-between"><span>快捷键</span><span class="muted mono">⌘K 命令面板 · ⌘\\ 证据台 · ⌘⇧\\ 全宽审阅 · ⌘1–4 切换</span></div>
        <div class="row-between"><span>版本</span><span class="muted mono">v4 · 本地运行 · 零云端上传</span></div>
      </div>`;
  }
  return `
  <div class="page-head">
    <div class="crumbs"><span>设置</span><span class="sep">/</span><span class="current">${tabs.find((t) => t[0] === state.settingsTab)[1]}</span></div>
    <div class="head-actions"><button class="btn btn--sm btn--ghost" data-act="surface" data-arg="inbox"><span class="kbd">Esc</span>返回</button></div>
  </div>
  <div class="stage-scroll">
    <div class="settings">
      <nav class="settings-nav" aria-label="设置导航">
        ${tabs.map(([id, label]) => `<button data-act="settings-tab" data-arg="${id}" ${state.settingsTab === id ? 'aria-current="true"' : ''}>${label}</button>`).join('')}
      </nav>
      <div class="settings-body">${body}</div>
    </div>
  </div>`;
}

/* ---------- 证据台 / 全宽审阅 ---------- */
function renderDiffLines(lines, mode) {
  if (mode === 'split') {
    const left = lines.filter((l) => l[0] !== 'add');
    const right = lines.filter((l) => l[0] !== 'del');
    const cell = (l) => {
      if (l[0] === 'hunk') return `<div class="ln hunk"><span class="n"></span><span class="code">${esc(l[1])}</span></div>`;
      const [kind, oldN, newN, code] = l;
      return `<div class="ln ${kind}"><span class="n">${kind === 'del' ? oldN : newN}</span><span class="code">${kind === 'add' ? '+' : kind === 'del' ? '−' : ' '}${hl(code)}</span></div>`;
    };
    return `<div class="ev-diff ev-diff--split"><div class="col">${left.map(cell).join('')}</div><div class="col">${right.map(cell).join('')}</div></div>`;
  }
  return `<div class="ev-diff">${lines.map((l) => {
    if (l[0] === 'hunk') return `<div class="ln hunk"><span class="n"></span><span class="n"></span><span class="code">${esc(l[1])}</span></div>`;
    const [kind, oldN, newN, code] = l;
    return `<div class="ln ${kind}"><span class="n">${oldN}</span><span class="n">${newN}</span><span class="code">${kind === 'add' ? '+' : kind === 'del' ? '−' : ' '}${hl(code)}</span></div>`;
  }).join('')}</div>`;
}

function renderCompactChanges() {
  const tt = totals();
  const entries = Object.entries(state.files);
  return `
  <div class="ev-scope">
    <span class="totals">${diffnum(tt.add, tt.del)}</span>
    <span class="muted">作用域</span>
    <select data-act="scope" aria-label="变更作用域">
      <option value="plan" ${state.scope === 'plan' ? 'selected' : ''}>计划总计</option>
      ${PLAN.steps.map((s) => `<option value="${s.id}" ${state.scope === s.id ? 'selected' : ''}>子任务：${esc(s.name)}</option>`).join('')}
      <option value="workspace" ${state.scope === 'workspace' ? 'selected' : ''}>工作区</option>
      <option value="last" ${state.scope === 'last' ? 'selected' : ''}>上一轮</option>
    </select>
    <span class="muted">${tt.accepted} 接受 · ${tt.rejected} 拒绝 · ${tt.pending} 未看</span>
  </div>
  <div class="ev-body">
    ${entries.map(([path, f]) => {
      const fs = fileState(f);
      const stats = fileStats(f);
      return `<div class="ev-file ev-file--compact" data-state="${fs}">
        <div class="ev-file-head">
          <span class="path">${esc(path)}</span>
          ${diffnum(stats.add, stats.del)}
          <span class="chip ${fs === 'accepted' ? 'chip--add' : fs === 'rejected' ? 'chip--del' : ''}">${fs === 'accepted' ? '已接受' : fs === 'rejected' ? '已拒绝' : fs === 'partial' ? '部分' : '未看'}</span>
        </div>
      </div>`;
    }).join('')}
    <div class="note">侧栏只做摘要与跳转。逐 hunk 决定必须在「全宽审阅」里做（代码行不折行）。</div>
    ${state.delivery === 'pending'
      ? `<button class="btn btn--verify" data-act="review-full">${icon('expand')}全宽审阅</button>`
      : `<div class="note">这次交付已${state.delivery === 'merged' ? '合入 main' : '放弃'}，不再需要审阅。</div>`}
  </div>`;
}

function renderFullReview() {
  const entries = Object.entries(state.files).filter(([p]) => !state.fileFilter || p.toLowerCase().includes(state.fileFilter.toLowerCase()));
  const tt = totals();
  const gate = planGate();
  return `
  <div class="ev-full-head">
    <button class="btn btn--sm" data-act="review-exit">${icon('chev', 'ic rot')}返回对话</button>
    <strong>${esc(PLAN.title)}</strong>
    <span class="chip chip--attend">${st('ready_to_merge')}</span>
    <span class="spacer" style="flex:1"></span>
    <span class="muted">全宽审阅 · 代码行不折行（横向滚动）</span>
    <button class="btn btn--sm btn--ghost" data-act="review-exit">Esc</button>
  </div>
  <div class="ev-scope">
    <span class="totals">${diffnum(tt.add, tt.del)}</span>
    <span class="muted">作用域</span>
    <select data-act="scope" aria-label="变更作用域">
      <option value="plan" ${state.scope === 'plan' ? 'selected' : ''}>计划总计</option>
      ${PLAN.steps.map((s) => `<option value="${s.id}" ${state.scope === s.id ? 'selected' : ''}>子任务：${esc(s.name)}</option>`).join('')}
      <option value="workspace" ${state.scope === 'workspace' ? 'selected' : ''}>工作区</option>
      <option value="last" ${state.scope === 'last' ? 'selected' : ''}>上一轮</option>
    </select>
    <span class="muted">${tt.accepted} 接受 · ${tt.rejected} 拒绝 · ${tt.pending} 未看</span>
    <span class="spacer" style="flex:1"></span>
    <div class="segmented" role="group" aria-label="视图">
      <button data-act="diff-mode" data-arg="unified" aria-pressed="${state.diffMode === 'unified'}">统一</button>
      <button data-act="diff-mode" data-arg="split" aria-pressed="${state.diffMode === 'split'}">双栏</button>
    </div>
  </div>
  <div class="ev-filter">
    ${icon('search')}<input id="file-filter" placeholder="筛选文件…" value="${esc(state.fileFilter)}" aria-label="筛选文件" />
    <span class="spacer" style="flex:1"></span>
    <button class="btn btn--sm btn--ghost" data-act="accept-all">未看的全部接受</button>
  </div>
  <div class="ev-body ev-body--full">
    <div class="ev-outline">
      ${Object.entries(state.files).map(([p, f]) => `<button class="outline-item" data-act="jump-file" data-arg="${esc(p)}">${icon('file')}<span class="truncate">${esc(p.split('/').pop())}</span><span class="chip ${fileState(f) === 'accepted' ? 'chip--add' : fileState(f) === 'rejected' ? 'chip--del' : ''}">${fileState(f) === 'accepted' ? '接受' : fileState(f) === 'rejected' ? '拒绝' : fileState(f) === 'partial' ? '部分' : '未看'}</span></button>`).join('')}
    </div>
    <div class="ev-files">
      ${entries.length ? entries.map(([path, f]) => {
        const fs = fileState(f);
        const stats = fileStats(f);
        return `<div class="ev-file" id="file-${esc(path)}" data-state="${fs}">
          <div class="ev-file-head">
            <span class="path">${esc(path)}</span>
            ${diffnum(stats.add, stats.del)}
            <span class="chip ${fs === 'accepted' ? 'chip--add' : fs === 'rejected' ? 'chip--del' : ''}">${fs === 'accepted' ? '已接受' : fs === 'rejected' ? '已拒绝' : fs === 'partial' ? '部分' : '未看'}</span>
          </div>
          ${f.hunks.map((h) => `<div class="hunk" data-state="${h.state}">
            <div class="hunk-bar">
              <span class="mono">${esc(h.head)}</span>
              <button class="btn btn--sm ${h.state === 'accepted' ? 'btn--verify' : ''}" data-act="hunk" data-arg="${esc(path)}|${h.id}|accept">${h.state === 'accepted' ? '已接受' : '接受'}</button>
              <button class="btn btn--sm ${h.state === 'rejected' ? 'btn--danger' : 'btn--ghost'}" data-act="hunk" data-arg="${esc(path)}|${h.id}|reject">${h.state === 'rejected' ? '已拒绝' : '拒绝'}</button>
            </div>
            ${renderDiffLines(h.lines, state.diffMode)}
          </div>`).join('')}
          <div class="ev-comment">
            ${f.comments.map((c) => `<div class="comment-item">${icon('comment')}<span>${esc(c)}</span></div>`).join('')}
            <div class="row"><input class="grow" id="comment-${esc(path)}" placeholder="对整个文件写一句意见（会作为下一轮 steer 的输入）…" aria-label="评论" /><button class="btn btn--sm" data-act="comment" data-arg="${esc(path)}">评论</button></div>
          </div>
        </div>`;
      }).join('') : '<div class="ev-empty"><div class="t">没有匹配的文件</div><div>清空筛选条件再看。</div></div>'}
    </div>
  </div>
  <div class="ev-foot">
    ${state.merged ? `<div class="note">已合入 main（1 个 merge commit）。要撤销只能整批 <span class="mono">git revert -m 1</span>，不能单独撤掉某个子任务。</div>` : `
    <div class="row">
      <button class="btn ${gate.ok ? 'btn--verify' : ''}" data-act="merge-open" ${gate.ok ? '' : 'disabled'} title="${gate.ok ? '' : gate.why}">合入 main…</button>
      <span class="gate-why">${gate.ok ? '' : `不能合入：${gate.why}`}</span>
    </div>
    ${PLAN.verifyFailed ? `<label class="row muted" style="gap:6px;font-size:var(--fs-code)"><input type="checkbox" data-act="force-merge" ${state.forceMerge ? 'checked' : ''} />我知道有 1 个子任务验证失败，仍要合入</label>` : ''}
    ${state.bulkAccepted ? `<label class="row muted" style="gap:6px;font-size:var(--fs-code)"><input type="checkbox" data-act="bulk-ack" ${state.bulkAck ? 'checked' : ''} />有 hunk 是批量接受的，我没有逐个看过</label>` : ''}
    <div class="note">合入 = 在 main 上生成 1 个 merge commit（保留子任务 commit）。<b>合入前</b>：按 hunk 接受/拒绝，只合入接受的部分；被拒绝的 hunk 仍留在工作树（不丢弃），下一轮可再处理。<b>合入后</b>：只能整批 <span class="mono">git revert -m 1</span>，不能单独撤掉某个子任务。</div>`}
  </div>`;
}

function renderEvidence() {
  const tabs = [['plan', '计划'], ['changes', '变更'], ['files', '文件'], ['terminal', '终端'], ['artifacts', '产物']];
  const thread = THREADS[state.threadId];
  const inRoom = state.surface === 'room';
  const head = () => `
    <div class="ev-head">
      <div class="ev-tabs" role="tablist">
        ${tabs.map(([id, label]) => `<button class="ev-tab" role="tab" aria-selected="${state.evTab === id}" data-act="ev-tab" data-arg="${id}">${label}</button>`).join('')}
      </div>
      <span class="spacer"></span>
      <button class="btn btn--sm btn--icon btn--ghost" data-act="ev-toggle" title="收起证据台">${icon('close')}</button>
    </div>`;

  if (state.reviewFull) return renderFullReview();

  if (inRoom) {
    return head() + `<div class="ev-body">
      ${state.room.card
        ? `<div class="artifact"><div class="t">需求卡：${esc(state.room.card.title)}</div><div class="d">${esc(state.room.card.bg)}</div><div class="d">未决：${esc(state.room.card.unresolved)}</div></div>`
        : '<div class="artifact"><div class="t">需求卡（未生成）</div><div class="d">点「收敛提炼」后，这里会出现可转交的需求卡。本轮圆桌不产生 diff。</div></div>'}
    </div>`;
  }

  if (state.evTab === 'changes') {
    if (!thread.planId) return head() + `<div class="ev-body"><div class="ev-empty"><div class="t">这个线程还没有改动</div><div>计划批准后才会创建工作树、才会动文件。</div></div></div>`;
    return head() + renderCompactChanges();
  }
  if (state.evTab === 'plan') {
    if (!thread.planId) return head() + `<div class="ev-body"><div class="ev-empty"><div class="t">这个线程还没有计划</div><div>计划会显示每个子任务的负责人、允许路径、验收命令与依赖。</div></div></div>`;
    return head() + `<div class="ev-body"><div class="dag">
      <div class="dag-tier"><span class="dag-tier-label">并行子任务 · 各自独立 worktree</span></div>
      ${PLAN.steps.map((s) => {
        const stats = fileStats(state.files[s.file]);
        return `<button class="dag-node" data-act="noop">
          <div class="top">${mark(s.state === 'failed' ? 'attend' : 'done')}${mono(s.owner)}<span class="name">${esc(s.name)}</span><span class="spacer" style="flex:1"></span>${diffnum(stats.add, stats.del)}</div>
          <div class="meta"><span>允许路径 ${esc(s.allow)}</span><span>验收 ${esc(s.verify)}</span><span>耗时 ${esc(s.dur)}</span>${s.fail ? `<span class="text-del">${esc(s.fail)}</span>` : ''}</div>
        </button>`;
      }).join('')}
      <div class="dag-join"></div>
      <div class="dag-tier"><span class="dag-tier-label">汇流 · 集成工作树</span></div>
      <div class="dag-node dag-node--merge">
        <div class="top">${mark('done')}${icon('branch')}<span class="name mono">integration/plan_7f3a</span><span class="spacer" style="flex:1"></span>${diffnum(totals().add, totals().del)}</div>
        <div class="meta"><span>3 个子任务已合入 · 越界校验通过</span><span class="text-del">与 main 冲突：main 已前进 3 个 commit</span></div>
      </div>
      <div class="dag-join"></div>
      <div class="dag-tier"><span class="dag-tier-label">交付</span></div>
      <div class="dag-node dag-node--main">
        <div class="top">${mark(state.merged ? 'done' : 'attend')}${icon('branch')}<span class="name mono">main</span><span class="spacer" style="flex:1"></span><span class="chip ${state.merged ? 'chip--add' : 'chip--attend'}">${state.merged ? st('merged') : st('ready_to_merge')}</span></div>
      </div>
    </div></div>`;
  }
  if (state.evTab === 'files') {
    return head() + `<div class="ev-body">
      ${Object.keys(state.files).map((p) => { const s = fileStats(state.files[p]); return `<button class="filecard" data-act="jump-file" data-arg="${esc(p)}">${icon('file')}<span class="path">${esc(p)}</span>${diffnum(s.add, s.del)}</button>`; }).join('')}
      <div class="note">原型只列本计划触碰的文件；生产实现保留完整文件树与快速搜索（见 07 §8.4 A17）。</div>
    </div>`;
  }
  if (state.evTab === 'terminal') {
    return head() + `<div class="ev-body">
      <div class="term"><div class="term-head">${icon('terminal')}<span class="cmd">$ pnpm --filter @aurora/notes test</span><span class="chip chip--del">exit 1</span></div>
        <div class="term-out"> ✓ parser.test.ts (11 tests) 12ms
 ✕ parser.test.ts > CRLF 归一化 3ms
   AssertionError: expected [ 'a', 'b\r' ] to deeply equal [ 'a', 'b' ]
 Test Files  1 failed (1)</div></div>
      <div class="term"><div class="term-head">${icon('terminal')}<span class="cmd">$ pnpm --filter @aurora/notes test -- parser</span><span class="chip chip--add">exit 0</span></div></div>
    </div>`;
  }
  return head() + `<div class="ev-body">
    <div class="artifact"><div class="t">需求卡</div><div class="d">来自圆桌的交接单（转交后出现在对应规划频道）。</div></div>
    <div class="artifact"><div class="t">验证记录</div><div class="d">${esc(PLAN.verify)}</div></div>
  </div>`;
}

/* ---------- 浮层 ---------- */
function paletteItems() {
  const hasPlan = Boolean(THREADS[state.threadId]?.planId) && state.surface === 'thread';
  const items = [
    { g: '动作', t: '新对话', k: '⌘N', act: 'new-thread' },
    { g: '动作', t: '新圆桌', k: '', act: 'new-room' },
    { g: '动作', t: state.evidenceOpen ? '收起证据台' : '打开证据台', k: '⌘\\', act: 'ev-toggle' },
    { g: '动作', t: '全宽审阅', k: '⌘⇧\\', act: 'review-full', disabled: !hasPlan },
    { g: '动作', t: '切换主题', k: '', act: 'theme' },
    ...Object.values(THREADS).map((t) => ({ g: t.kind === 'room' ? '圆桌' : '线程', t: t.title, k: '', act: 'open', arg: t.id })),
    ...Object.keys(state.files).map((p) => ({ g: '文件', t: p, k: '', act: 'review-file', arg: p })),
    ...Object.values(AGENTS).map((a) => ({ g: '角色', t: `${a.name} · ${a.engine}`, k: '', act: 'roster-jump', arg: a.id })),
  ];
  const q = state.palette.q.trim().toLowerCase();
  const filtered = q ? items.filter((i) => i.t.toLowerCase().includes(q) || i.g.toLowerCase().includes(q)) : items;
  if (!q && state.palette.recent.length) {
    const recents = state.palette.recent.map((t) => items.find((i) => i.t === t)).filter(Boolean);
    return [...recents.map((i) => ({ ...i, g: '最近' })), ...filtered];
  }
  return filtered;
}

function renderOverlay() {
  if (!state.palette.open) return '';
  const items = paletteItems();
  const groups = [...new Set(items.map((i) => i.g))];
  let flat = 0;
  return `<div class="overlay" data-act="palette-close">
    <div class="palette" role="dialog" aria-label="命令面板" aria-modal="true">
      <input id="palette-input" placeholder="搜索线程、文件、角色或动作…" value="${esc(state.palette.q)}" autocomplete="off" />
      <div class="palette-list">
        ${groups.map((g) => `<div class="palette-group">${g}</div>
          ${items.filter((i) => i.g === g).map((i) => {
            const idx = flat++;
            return `<button class="palette-item" data-act="${i.act}" data-arg="${i.arg ?? ''}" data-idx="${idx}" data-active="${idx === state.palette.idx}" ${i.disabled ? 'disabled title="这个线程还没有计划"' : ''}><span>${esc(i.t)}</span><span class="k">${i.k ? `<span class="kbd">${i.k}</span>` : ''}</span></button>`;
          }).join('')}`).join('')}
        ${items.length ? '' : '<div class="palette-group">没有匹配项</div>'}
      </div>
    </div>
  </div>`;
}

function renderMergeDialog() {
  if (!state.mergeDialog) return '';
  const tt = totals();
  return `<div class="overlay" data-act="merge-cancel">
    <div class="receipt-dialog" role="dialog" aria-modal="true" aria-label="合入确认">
      <h2>将发生什么</h2>
      <ul class="receipt-list">
        <li><span>目标</span><b class="mono">main ← integration/plan_7f3a</b></li>
        <li><span>方式</span><b>1 个 merge commit（保留 3 个子任务 commit）</b></li>
        <li><span>内容</span><b>${tt.accepted} 个 hunk 合入${tt.rejected ? `，${tt.rejected} 个已拒绝（仍留在工作树，不会合入）` : ''} · ${plainDiff(tt.add, tt.del)}</b></li>
        <li><span>冲突</span><b>${state.conflictResolved ? '已解冲突' : '<span class="text-del">与 main 有冲突（未解决）—— 现在不能合入</span>'}</b></li>
        ${PLAN.verifyFailed ? `<li><span>验证</span><b class="text-del">⚠ 1 个子任务验证失败（你已勾选继续）</b></li>` : ''}
        ${state.bulkAccepted ? `<li><span>批量</span><b class="text-del">⚠ 有 hunk 是批量接受的，你已确认</b></li>` : ''}
        <li><span>撤销</span><b>只能整批 <span class="mono">git revert -m 1</span>；不能单独撤掉某个子任务</b></li>
      </ul>
      <div class="row" style="justify-content:flex-end;gap:8px">
        <button class="btn" data-act="merge-cancel">再看一遍</button>
        <button class="btn btn--verify" data-act="merge-confirm">合入 main</button>
      </div>
    </div>
  </div>`;
}

function renderDropDialog() {
  if (!state.dropDialog) return '';
  const tt = totals();
  return `<div class="overlay" data-act="drop-cancel">
    <div class="receipt-dialog" role="dialog" aria-modal="true" aria-label="放弃交付确认">
      <h2>放弃这次交付？</h2>
      <ul class="receipt-list">
        <li><span>将丢弃</span><b>integration/plan_7f3a 工作树与 3 个子任务的全部改动（${plainDiff(tt.add, tt.del)}）</b></li>
        <li><span>不可恢复</span><b>工作树删除后无法找回，除非让 agent 重做</b></li>
        <li><span>main</span><b>不受影响（尚未合入）</b></li>
      </ul>
      <div class="row" style="justify-content:flex-end;gap:8px">
        <button class="btn" data-act="drop-cancel">取消</button>
        <button class="btn btn--danger" data-act="drop-confirm">放弃交付</button>
      </div>
    </div>
  </div>`;
}

function renderToasts() {
  return state.toasts.map((t) => `<div class="toast" data-level="${t.level}">
    ${mark(t.level === 'attend' ? 'attend' : 'done')}
    <div><div class="t">${esc(t.t)}</div><div class="d">${esc(t.d)}</div></div>
    <button class="btn btn--sm btn--icon btn--ghost" data-act="toast-close" data-arg="${t.id}">${icon('close')}</button>
  </div>`).join('');
}

/* ---------- 渲染入口 ---------- */
function render() {
  const app = $('#app');
  if (state.firstRun) {
    app.className = 'app app--firstrun';
    app.innerHTML = renderFirstRun();
    $('#overlay-root').innerHTML = '';
    $('#toasts').innerHTML = renderToasts();
    document.documentElement.dataset.theme = state.theme;
    return;
  }
  const thread = THREADS[state.threadId];
  let stage = '';
  if (state.surface === 'inbox') stage = renderInbox();
  else if (state.surface === 'thread') stage = renderThread(thread);
  else if (state.surface === 'room') stage = renderRoom(state.newRoom ?? THREADS.r1);
  else if (state.surface === 'assets') stage = renderAssets();
  else stage = renderSettings();

  app.className = `app ${state.reviewFull ? 'app--review' : ''}`;
  app.dataset.evidence = state.evidenceOpen || state.reviewFull ? 'open' : 'closed';
  app.dataset.drawer = state.drawer ? 'open' : 'closed';
  app.innerHTML = `
    ${state.reviewFull ? '' : renderSidebar()}
    ${state.reviewFull ? '' : `<main class="stage" id="center-pane">${stage}</main>`}
    <aside class="evidence ${state.reviewFull ? 'evidence--full' : ''}" aria-label="证据台">${state.evidenceOpen || state.reviewFull ? renderEvidence() : ''}</aside>`;

  $('#overlay-root').innerHTML = renderOverlay() + renderMergeDialog() + renderDropDialog();
  $('#toasts').innerHTML = renderToasts();
  document.documentElement.dataset.theme = state.theme;

  const sc = $('#stream-scroll');
  if (sc && state.scrollBottom) { sc.scrollTop = sc.scrollHeight; state.scrollBottom = false; }

  if (!state.deliverySeen) {
    state.deliverySeen = true;
    document.querySelectorAll('.delivery-card .diffnum .add, .delivery-card .diffnum .del').forEach((el) => {
      const target = Number(el.textContent.replace(/[^0-9]/g, ''));
      const sign = el.textContent.trim().startsWith('+') ? '+' : '−';
      if (!target) return;
      const start = performance.now();
      const step = (now) => {
        const p = Math.min(1, (now - start) / 620);
        el.textContent = `${sign}${Math.round(target * (1 - Math.pow(1 - p, 3)))}`;
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }
  if (state.palette.open) {
    const pi = $('#palette-input');
    if (pi) { pi.focus(); pi.setSelectionRange(pi.value.length, pi.value.length); }
  }
}

/* ---------- 行为 ---------- */
function toast(t, d, level = 'info') {
  const id = `t${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  state.toasts.push({ id, t, d, level });
  render();
  setTimeout(() => { state.toasts = state.toasts.filter((x) => x.id !== id); render(); }, 5200);
}

function applyEvidenceContext() {
  const narrow = window.innerWidth <= 1023;
  if (state.surface === 'thread') {
    const t = THREADS[state.threadId];
    state.reviewFull = false;
    state.evidenceOpen = !narrow && t.planId !== null && PLAN.status === 'ready_to_merge' && !state.merged;
    state.evTab = t.planId ? 'changes' : 'plan';
    state.scope = 'plan';
  } else if (state.surface === 'room') {
    state.reviewFull = false;
    state.evidenceOpen = !narrow;
    state.evTab = 'artifacts';
  } else {
    state.reviewFull = false;
    state.evidenceOpen = false;
  }
}

function resolveInbox(id) {
  const item = state.inbox.find((i) => i.id === id);
  if (item) item.resolved = true;
}

const actions = {
  surface: (arg) => { state.surface = arg; state.drawer = false; state.scrollBottom = true; applyEvidenceContext(); },
  open: (arg) => { state.threadId = arg; state.surface = THREADS[arg].kind === 'room' ? 'room' : 'thread'; state.drawer = false; state.scrollBottom = true; applyEvidenceContext(); },
  drawer: () => { state.drawer = !state.drawer; },
  theme: () => { state.theme = state.theme === 'dark' ? 'light' : 'dark'; },
  'theme-set': (arg) => { state.theme = arg; },
  'ev-toggle': () => { state.reviewFull = false; state.evidenceOpen = !state.evidenceOpen; },
  'ev-tab': (arg) => { state.evTab = arg; state.evidenceOpen = true; state.reviewFull = false; },
  'review-full': (arg) => {
    // 守卫只判"这个线程有没有计划"；从收件箱点进来时先切到该卡所属线程（R3 ①）
    const targetId = arg && THREADS[arg] ? arg : state.threadId;
    const t = THREADS[targetId];
    if (!t?.planId) { toast('这个线程还没有计划', '全宽审阅只在有交付的线程里可用'); return; }
    state.threadId = targetId;
    state.surface = 'thread';
    state.reviewFull = true; state.evTab = 'changes'; state.scope = 'plan';
  },
  'review-exit': () => { state.reviewFull = false; },
  'diff-mode': (arg) => { state.diffMode = arg; },
  scope: (_, el) => { state.scope = el.value; },
  fold: (arg) => { state.folds[arg] = !state.folds[arg]; },
  hunk: (arg) => {
    if (state.delivery !== 'pending') { toast('已定稿', '合入或放弃之后不能再改 hunk 决定'); return; }
    const [path, hid, verb] = arg.split('|');
    const f = state.files[path];
    const h = f.hunks.find((x) => x.id === hid);
    h.state = h.state === (verb === 'accept' ? 'accepted' : 'rejected') ? 'pending' : verb === 'accept' ? 'accepted' : 'rejected';
  },
  'accept-all': () => {
    if (state.delivery !== 'pending') { toast('已定稿', '合入或放弃之后不能再改 hunk 决定'); return; }
    Object.values(state.files).forEach((f) => f.hunks.forEach((h) => { if (h.state === 'pending') h.state = 'accepted'; }));
    state.bulkAccepted = true;
  },
  'bulk-ack': () => { state.bulkAck = !state.bulkAck; },
  comment: (arg) => {
    const el = document.getElementById(`comment-${arg}`);
    const v = el?.value?.trim();
    if (!v) return;
    state.files[arg].comments.push(v);
    toast('评论已记录', '会作为下一轮 steer 的输入发给 agent');
  },
  'jump-file': (arg) => {
    const t = THREADS[state.threadId];
    if (state.surface !== 'thread' || !t?.planId) { toast('这个线程还没有改动', '文件审阅只在有交付的线程里可用'); return; }
    state.reviewFull = true;
    setTimeout(() => { const el = document.getElementById(`file-${arg}`); if (el) el.scrollIntoView({ block: 'start' }); }, 0);
  },
  'review-file': (arg) => {
    const t = THREADS[state.threadId];
    if (state.surface !== 'thread' || !t?.planId) { toast('这个线程还没有改动', '文件审阅只在有交付的线程里可用'); return; }
    state.reviewFull = true; state.evTab = 'changes';
  },
  perm: (arg) => {
    const [id, how] = arg.split(':');
    resolveInbox(id);
    toast(how === 'deny' ? '已拒绝' : '已放行', how === 'deny' ? '该命令不会执行，agent 会收到拒绝原因。' : how === 'once' ? '仅本次有效；下次同类操作仍会问你。' : '本会话内同类操作不再询问。');
  },
  approve: (arg) => {
    if (arg) resolveInbox(arg);
    state.planApproved = true;
    THREADS.t4.planApproved = true;
    toast('计划已批准', '子任务已派工；执行中若越界会来问你', 'attend');
  },
  revise: (arg) => {
    const [id, how] = arg.split(':');
    if (how === 'approve') { resolveInbox(id); toast('已批准修订', '规划者会按缩小后的范围重新出计划'); }
    else if (how === 'abort') { resolveInbox(id); toast('已中止计划', '工作树已回收，main 未被改动'); }
    else { state.surface = 'thread'; state.threadId = 't4'; applyEvidenceContext(); }
  },
  'plan-adjust': () => { state.surface = 'thread'; state.threadId = 't4'; state.composer = '请调整执行计划：'; state.scrollBottom = true; applyEvidenceContext(); },
  'plan-toggle': () => { state.planDockOpen = !state.planDockOpen; },
  'force-merge': () => { state.forceMerge = !state.forceMerge; },
  'merge-open': () => { state.mergeDialog = true; },
  'merge-cancel': () => { state.mergeDialog = false; },
  'merge-confirm': () => {
    state.mergeDialog = false;
    state.merged = true;
    state.delivery = 'merged';
    state.inbox.forEach((i) => { if (i.kind === 'delivery' || i.kind === 'conflict') i.resolved = true; });
    const tt = totals();
    toast('已合入 main', `${tt.accepted} 个 hunk 合入 · ${tt.rejected} 个已拒绝 · ${plainDiff(tt.add, tt.del)} · 1 个 merge commit`);
    state.scrollBottom = true;
  },
  'drop-open': () => { state.dropDialog = true; },
  'drop-cancel': () => { state.dropDialog = false; },
  'drop-confirm': () => {
    state.dropDialog = false;
    state.inbox.forEach((i) => { if (i.kind === 'delivery' || i.kind === 'conflict') i.resolved = true; });
    state.delivery = 'dropped';
    toast('已放弃这次交付', 'integration 工作树已删除；main 未被改动');
  },
  rerun: () => toast('已重跑验证', 'OpenCode 执行者正在重跑 parser.test.ts（被拒绝的 hunk 仍在工作树，结果不受影响）'),
  reassign: () => toast('已换人', 'st_test 改派给 Codex 执行者'),
  conflict: (arg) => {
    const [id, how] = arg.split(':');
    if (how === 'agent') { resolveInbox(id); state.conflictResolved = true; toast('已让 agent 解冲突', '解完会重新进入待你验收'); }
    else { state.surface = 'thread'; state.threadId = 't1'; state.evidenceOpen = true; state.evTab = 'plan'; state.scrollBottom = true; }
  },
  steer: () => { state.surface = 'thread'; state.threadId = 't2'; state.composer = '（插话）'; state.scrollBottom = true; applyEvidenceContext(); },
  'stop-run': (arg) => { const i = RUNNING.findIndex((r) => r.id === arg); if (i >= 0) RUNNING.splice(i, 1); resolveInbox(arg); toast('已停止', '该回合会说明做到哪一步、改了什么、没改什么'); },
  later: (arg) => { resolveInbox(arg); },
  'brief-dismiss': () => { state.briefDismissed = true; },
  'new-thread': () => { state.surface = 'thread'; state.threadId = 't4'; state.scrollBottom = true; applyEvidenceContext(); toast('新对话', '已创建（原型：复用现有线程演示）'); },
  'new-room': () => { state.surface = 'room'; applyEvidenceContext(); toast('新圆桌', '已创建（原型：复用现有圆桌演示）'); },
  'pick-open': () => { state.room.pickOpen = true; },
  'pick-close': () => { state.room.pickOpen = false; },
  pick: (arg) => { state.room.picked = arg; state.room.pickOpen = false; },
  'req-card': () => {
    state.scrollBottom = true;
    state.room.card = {
      title: 'parser 归一化归属',
      bg: 'parser 与 render 之间存在重复的行尾处理，导致 Diff 失真。',
      decisions: '归一化收敛到 parser；抽 normalize(input, format)，默认 text。',
      out: '本期不改二进制格式支持。',
      unresolved: THREADS.r1.unresolved,
      paths: 'src/engine/parser.ts · src/engine/render.ts',
    };
  },
  'req-handoff': () => {
    const id = 't3';
    THREADS[id] = { id, kind: 'planner', title: '需求：parser 归一化归属', workspace: 'repo', branch: 'main', planId: null, planApproved: false, presence: 'running',
      turns: [{ role: 'user', text: '（来自需求卡）请基于这张卡出执行计划。', chips: ['worktree · main', 'Main Planner', '边界：询问'] }] };
    state.newThread = { id, card: state.room.card };
    state.room.handed = true;
    state.threadId = id;
    state.surface = 'thread';
    state.scrollBottom = true;
    applyEvidenceContext();
    toast('已转交', '新建了一条干净的规划频道，只带这张需求卡');
  },
  'back-to-room': () => { state.surface = 'room'; applyEvidenceContext(); },
  'rule-new': () => { state.rules.unshift({ id: `r${Date.now()}`, text: '（新规则）', source: '工作区记忆 · repo', usedBy: ['mp'], injected: false, enabled: true, updatedAt: '刚刚', updatedBy: '你', affected: 0 }); state.ruleEdit = state.rules[0].id; },
  'rule-edit': (arg) => { state.ruleEdit = arg; },
  'rule-cancel': () => { state.ruleEdit = null; },
  'rule-save': (arg) => {
    const v = document.getElementById('rule-edit')?.value?.trim();
    const r = state.rules.find((x) => x.id === arg);
    if (r && v) { r.text = v; r.injected = true; r.updatedAt = '刚刚'; r.updatedBy = '你'; }
    state.ruleEdit = null;
    toast('已保存', '下一轮起生效');
  },
  'rule-toggle': (arg) => { const r = state.rules.find((x) => x.id === arg); r.enabled = !r.enabled; if (!r.enabled) r.injected = false; },
  'settings-tab': (arg) => { state.settingsTab = arg; },
  roster: (arg) => { state.rosterSel = arg; },
  stance: (arg) => { AGENTS[state.rosterSel].stance = arg; },
  trust: (arg) => { AGENTS[state.rosterSel].trust = arg; },
  'roster-jump': (arg) => { state.surface = 'settings'; state.settingsTab = 'roster'; state.rosterSel = arg; applyEvidenceContext(); },
  palette: () => { state.palette.open = true; state.palette.q = ''; state.palette.idx = 0; },
  'palette-close': () => { state.palette.open = false; },
  syslog: () => { state.syslog.open = !state.syslog.open; },
  'syslog-close': () => { state.syslog.open = false; },
  'syslog-copy': () => toast('已复制', '系统日志已复制到剪贴板（原型未实现剪贴板）'),
  'toast-close': (arg) => { state.toasts = state.toasts.filter((t) => t.id !== arg); },
  send: () => {
    const text = state.composer.trim() || '把这次重构拆成可并行的子任务，出一份执行计划。';
    const thread = THREADS[state.threadId];
    thread.turns.push({ role: 'user', text, chips: ['worktree · main', 'Main Planner', '边界：询问'] });
    state.composer = '';
    state.scrollBottom = true;
    startLiveTurn();
  },
  stop: () => {
    if (!state.live) return;
    clearInterval(startLiveTurn.timer);
    const t = state.live.turn;
    t.live = false;
    t.progress.done = '已停止 · 完成 1/3 步 · 已改动 0 个文件';
    state.live = null;
    toast('已停止', '回合会说明做到哪一步、改了什么、没改什么。');
  },
  'firstrun-pick': () => { state.firstRunFound = true; },
  'firstrun-paste': () => toast('粘贴路径', '原型未实现路径输入框'),
  'firstrun-intent': (arg) => {
    state.firstRun = false;
    if (arg === 'review') {
      state.newRoom = { id: 'r2', kind: 'room', title: '新圆桌', workspace: 'repo', branch: 'main', members: ['mp', 'ar', 'sr'], speeches: [], unresolved: '（还没有未决事项）' };
      state.surface = 'room';
    } else {
      const id = `t${Date.now().toString(36)}`;
      THREADS[id] = { id, kind: 'planner', title: arg === 'plan' ? '新任务' : '新问题', workspace: 'repo', branch: 'main', planId: null, planApproved: false, presence: 'running', turns: [] };
      state.threadId = id;
      state.surface = 'thread';
      state.composer = arg === 'plan' ? '把这次重构拆成可并行的子任务，出一份执行计划。' : '只读探查：渲染管线里有哪些重复的行尾处理？';
    }
    applyEvidenceContext();
  },
  noop: () => {},
};

function startLiveTurn() {
  const thread = THREADS[state.threadId];
  const turn = {
    role: 'agent', agent: 'mp', live: true, elapsed: 0,
    progress: { running: '正在读取 4 个文件 · 2 次搜索', done: '已读取 4 个文件 · 2 次搜索 · 用时 6s', tools: [['Read', 'src/engine/parser.ts', 'ok', 'exit 0'], ['Grep', '"trimEnd" src/**', 'ok', '2 hits']] },
    prose: ['收到。我会先读 <span class="cite">‹/› parser.ts (line 1)</span>，再决定是否需要拆子任务。'],
    files: [],
  };
  thread.turns.push(turn);
  state.live = { turn, t: 0 };
  state.scrollBottom = true;
  render();
  clearInterval(startLiveTurn.timer);
  startLiveTurn.timer = setInterval(() => {
    if (!state.live) return clearInterval(startLiveTurn.timer);
    state.live.t += 1;
    turn.elapsed = state.live.t;
    const el = document.getElementById('live-timer');
    if (el) el.textContent = `${turn.elapsed}s`;
    if (state.live.t === 2) { turn.progress.running = '正在改 src/engine/parser.ts'; const r = document.querySelector('.progress-row span:nth-child(2)'); if (r) r.textContent = turn.progress.running; }
    if (state.live.t >= 6) {
      clearInterval(startLiveTurn.timer);
      turn.live = false;
      state.live = null;
      thread.turns.push({ role: 'agent', agent: 'mp', dur: '—', system: 'plan-proposed' });
      toast('计划已提出', '等你批准后才会动文件。', 'attend');
      state.scrollBottom = true;
      render();
      if (state.queue.length) {
        const next = state.queue.shift();
        thread.turns.push({ role: 'user', text: next, chips: ['worktree · main', 'Main Planner', '边界：询问'] });
        startLiveTurn();
      }
    }
  }, 1000);
}

/* ---------- 事件 ---------- */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'palette-close' && e.target.closest('.palette')) return;
  if ((act === 'merge-cancel' || act === 'drop-cancel') && e.target.closest('.receipt-dialog')) return;
  if (act === 'scope') return;
  const fn = actions[act];
  if (!fn) return;
  e.preventDefault();
  if (['open', 'new-thread', 'new-room', 'surface', 'roster-jump'].includes(act)) {
    const label = el.textContent?.trim();
    if (label) state.palette.recent = [label, ...state.palette.recent.filter((x) => x !== label)].slice(0, 4);
  }
  fn(el.dataset.arg, el);
  render();
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'composer') { state.composer = e.target.value; return; }
  if (e.target.id === 'palette-input') { state.palette.q = e.target.value; state.palette.idx = 0; render(); return; }
  if (e.target.id === 'file-filter') { state.fileFilter = e.target.value; const p = e.target.selectionStart; render(); const f = document.getElementById('file-filter'); if (f) { f.focus(); f.setSelectionRange(p, p); } return; }
  if (e.target.id === 'syslog-q') { state.syslog.q = e.target.value; const p = e.target.selectionStart; render(); const f = document.getElementById('syslog-q'); if (f) { f.focus(); f.setSelectionRange(p, p); } }
});

document.addEventListener('change', (e) => {
  if (e.target.dataset?.act === 'scope') { actions.scope(null, e.target); render(); }
  if (e.target.dataset?.act === 'force-merge') { actions['force-merge'](); render(); }
  if (e.target.dataset?.act === 'bulk-ack') { actions['bulk-ack'](); render(); }
  if (e.target.dataset?.act === 'trust') { actions.trust(e.target.dataset.arg); render(); }
  if (e.target.id === 'syslog-kind') { state.syslog.kind = e.target.value; render(); }
});

document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); state.palette.open = !state.palette.open; state.palette.q = ''; state.palette.idx = 0; render(); return; }
  if (mod && e.shiftKey && e.key === '\\') { e.preventDefault(); actions['review-full'](); render(); return; }
  if (mod && e.key === '\\') { e.preventDefault(); actions['ev-toggle'](); render(); return; }
  if (mod && e.key.toLowerCase() === 'b') { e.preventDefault(); actions.drawer(); render(); return; }
  if (mod && e.key.toLowerCase() === 'n') { e.preventDefault(); actions['new-thread'](); render(); return; }
  if (mod && ['1', '2', '3', '4'].includes(e.key)) { e.preventDefault(); actions.surface(['inbox', 'thread', 'room', 'assets'][Number(e.key) - 1]); render(); return; }
  if (e.key === 'Escape') {
    if (state.mergeDialog) { state.mergeDialog = false; render(); return; }
    if (state.dropDialog) { state.dropDialog = false; render(); return; }
    if (state.reviewFull) { state.reviewFull = false; render(); return; }
    if (state.palette.open) { state.palette.open = false; render(); return; }
    if (state.syslog.open) { state.syslog.open = false; render(); return; }
    if (state.surface === 'settings') { state.surface = 'inbox'; render(); return; }
    if (state.drawer) { state.drawer = false; render(); }
    return;
  }
  if (state.palette.open) {
    const items = paletteItems();
    if (e.key === 'ArrowDown') { e.preventDefault(); state.palette.idx = Math.min(items.length - 1, state.palette.idx + 1); render(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); state.palette.idx = Math.max(0, state.palette.idx - 1); render(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      const it = items[state.palette.idx];
      if (it && !it.disabled) { state.palette.open = false; actions[it.act]?.(it.arg); render(); }
      return;
    }
  }
  if (e.target.id === 'composer' && e.key === 'Enter') {
    e.preventDefault();
    if (mod) { actions.send(); render(); return; }
    const text = state.composer.trim();
    if (!text) return;
    state.queue.push(text);
    state.composer = '';
    toast('已排队', '回合结束后自动发送；⌘Enter 可立即插话');
    render();
  }
});

let wasNarrow = window.innerWidth <= 1023;
window.addEventListener('resize', () => {
  const narrow = window.innerWidth <= 1023;
  if (narrow && !wasNarrow) { state.evidenceOpen = false; state.reviewFull = false; render(); }
  wasNarrow = narrow;
});

/* 原型控制台 */
const protoButtons = [
  ['模拟离开 42 分钟', () => { state.away = true; state.surface = 'inbox'; state.briefDismissed = false; }],
  ['真首启', () => { state.firstRun = true; state.firstRunFound = false; }],
  ['开始一轮运行', () => { state.surface = 'thread'; state.threadId = 't1'; actions.send(); }],
  ['全宽审阅', () => { state.surface = 'thread'; state.threadId = 't1'; actions['review-full'](); }],
  ['触发权限请求', () => { state.surface = 'inbox'; state.inbox.forEach((i) => { if (i.kind === 'perm') i.resolved = false; }); }],
  ['触发冲突', () => { state.surface = 'inbox'; state.inbox.forEach((i) => { if (i.kind === 'conflict') i.resolved = false; }); state.conflictResolved = false; }],
  ['切深色', () => { state.theme = state.theme === 'dark' ? 'light' : 'dark'; }],
  ['打开命令面板', () => { state.palette.open = true; }],
];
const protoGrid = $('#proto-grid');
if (protoGrid) {
  protoGrid.innerHTML = protoButtons.map(([label], i) => `<button class="btn btn--sm" data-proto="${i}">${label}</button>`).join('');
  protoGrid.addEventListener('click', (e) => {
    const b = e.target.closest('[data-proto]');
    if (!b) return;
    protoButtons[Number(b.dataset.proto)][1]();
    render();
  });
}
if (new URLSearchParams(location.search).get('proto') === '0') {
  const el = document.getElementById('proto');
  if (el) el.remove();
}
if (new URLSearchParams(location.search).get('firstrun') === '1') state.firstRun = true;

window.__state = state;
applyEvidenceContext();
render();
