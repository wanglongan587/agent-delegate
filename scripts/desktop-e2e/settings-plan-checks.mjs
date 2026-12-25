/**
 * Plan-driven assertions for the Settings redesign, executed inside the real Tauri WebView2
 * through CDP. Every check corresponds to one row of
 * docs/design/2026-experience-redesign/SETTINGS-REDESIGN-PLAN.md §4.
 */

const HELPERS = `
  const q = (s, r = document) => r.querySelector(s);
  const qa = (s, r = document) => Array.from(r.querySelectorAll(s));
  const cs = (el) => (el ? getComputedStyle(el) : null);
  const rect = (el) => (el ? el.getBoundingClientRect() : null);
  const cssVar = (name) => {
    const host = document.querySelector('.settings-shell') || document.body;
    const probe = document.createElement('span');
    probe.style.color = 'var(' + name + ')';
    host.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  };
  const num = (v) => Number.parseFloat(v);
`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => Number.parseFloat(v);

function evalIn(cdp, body) {
  return cdp.evaluate(`(async () => { ${HELPERS}\n${body} })()`);
}

function ok(id, title, pass, detail) {
  return { id, title, ok: Boolean(pass), detail };
}

/* ── A. Engines ───────────────────────────────────────────────────────── */

async function enginesChecks(cdp, expect, results) {
  const shell = await evalIn(
    cdp,
    `const shell = q('.settings-shell');
     const tabs = qa('.settings-category-tab');
     const active = q('.settings-category-tab.is-active');
     const h2 = q('.settings-shell h2');
     const subtitle = q('.settings-shell .view-subtitle');
     const headBtns = qa('.v6-settings-head-actions button');
     return {
       overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
       shellDisplay: cs(shell).display,
       cols: cs(shell).gridTemplateColumns,
       gap: cs(shell).gap,
       paddingTop: cs(shell).paddingTop,
       tabs: tabs.map((t) => ({ text: t.textContent.trim(), hasSvg: Boolean(t.querySelector('svg')), h: Math.round(rect(t).height), fs: cs(t).fontSize, bg: cs(t).backgroundColor, weight: cs(t).fontWeight, borderColor: cs(t).borderTopColor })),
       activeText: active?.textContent.trim(),
       surface: cssVar('--bg-surface'),
       h2: { text: h2?.textContent.trim(), fs: cs(h2).fontSize, weight: cs(h2).fontWeight },
       subtitleFs: cs(subtitle).fontSize,
       headBtns: headBtns.map((b) => ({ text: b.textContent.trim(), cls: b.className, border: cs(b).borderTopWidth, bg: cs(b).backgroundColor, h: Math.round(rect(b).height) })),
     };`,
  );
  const ex = expect;
  results.push(
    ok('A1', '零横向溢出；外壳 200px 导航 + 内容；gap 28px；padding-top 24px',
      shell.overflowX <= 0 &&
        shell.cols.startsWith(`${ex.shell.navWidth}px`) &&
        shell.gap === `${ex.shell.gap}px` &&
        shell.paddingTop === `${ex.shell.paddingTop}px`,
      { overflowX: shell.overflowX, cols: shell.cols, gap: shell.gap, paddingTop: shell.paddingTop }),
  );
  results.push(
    ok('A2', '3 个分类 tab 纯文字、高 36px、14px；选中项白底 600 字重 + 非透明描边；未选中透明底',
      shell.tabs.length === ex.tabs.count &&
        shell.tabs.every((t) => !t.hasSvg && t.h === ex.tabs.height && t.fs === ex.tabs.fontSize) &&
        shell.tabs.filter((t) => t.bg === shell.surface && Number(t.weight) === ex.tabs.activeWeight && t.borderColor !== 'rgba(0, 0, 0, 0)').length === 1 &&
        shell.tabs.filter((t) => t.bg === 'rgba(0, 0, 0, 0)').length === ex.tabs.count - 1 &&
        shell.activeText === '引擎',
      shell.tabs),
  );
  results.push(
    ok('A3', '页标题 20px/600；副标题 14px',
      shell.h2.fs === ex.title.fontSize && Number(shell.h2.weight) === ex.title.weight && shell.subtitleFs === '14px',
      shell.h2),
  );
  results.push(
    ok('A4', '页头两个操作为次级表面按钮（1px 描边 + surface 底 + 30px 高）',
      shell.headBtns.length === 2 &&
        shell.headBtns.every((b) => /\bbtn\b/.test(b.cls) && !/btn-ghost/.test(b.cls) && b.border === '1px' && b.bg === shell.surface && b.h === 30),
      shell.headBtns),
  );

  const rows = await evalIn(
    cdp,
    `const rows = qa('[data-engine-row]');
     const first = rows[0];
     const parent = first?.parentElement;
     const group = first?.closest('.v6-set-group');
     const addColor = cssVar('--sig-add');
     const delColor = cssVar('--sig-del');
     return {
       count: rows.length,
       widths: rows.map((r) => Math.round(rect(r).width)),
       sameParent: rows.every((r) => r.parentElement === parent),
       parentBorder: group ? cs(group).borderTopWidth : null,
       parentLeftBorder: group ? cs(group).borderLeftWidth : null,
       parentRadius: group ? cs(group).borderTopLeftRadius : null,
       rowBorderTops: rows.map((r) => cs(r).borderTopWidth),
       pills: rows.map((r) => {
         const pill = q('[data-engine-pill]', r);
         return { status: r.getAttribute('data-engine-status'), text: pill?.textContent.trim() ?? '', color: cs(pill).color, hasSvg: Boolean(pill?.querySelector('svg')) };
       }),
       chipsPerRow: rows.map((r) => qa('.engine-consequence-item', r).length),
       sharedNotes: qa('[data-engines-shared-note]').length,
       quotas: rows.map((r) => {
         const bar = q('.engine-quota__bar', r);
         const row = q('[data-quota-contradiction]', r);
         return {
           status: r.getAttribute('data-engine-status'),
           barH: bar ? Math.round(rect(bar).height) : null,
           role: bar?.getAttribute('role') ?? null,
           valueNow: bar?.getAttribute('aria-valuenow') ?? null,
           hasValueMax: bar?.getAttribute('aria-valuemax') === '100',
           contradiction: Boolean(row),
         };
       }),
       alerts: rows.map((r) => {
         const a = q('.engine-recovery-row', r);
         if (!a) return null;
         return { borderLeft: cs(a).borderLeftWidth, hasBtn: Boolean(q('button.btn', a)), btnText: q('button.btn', a)?.textContent.trim() ?? '' };
       }),
       details: rows.map((r) => { const d = q('details.engine-details', r); return { exists: Boolean(d), open: d?.open ?? null, firstText: q('summary', d)?.textContent.trim() ?? '' }; }),
       addColor, delColor,
     };`,
  );
  const widths = rows.widths;
  results.push(
    ok('A5', '4 个引擎行同宽（±1px）、同一 inset group（1px 描边 + 圆角 token）、行间 hairline',
      rows.count === 4 &&
        rows.sameParent &&
        Math.max(...widths) - Math.min(...widths) <= 1 &&
        rows.parentBorder === '1px' && rows.parentLeftBorder === '1px' &&
        num(rows.parentRadius) >= 10 &&
        rows.rowBorderTops[0] === '0px' &&
        rows.rowBorderTops.slice(1).every((b) => b === '1px'),
      { widths, parentBorder: rows.parentBorder, parentRadius: rows.parentRadius, rowBorderTops: rows.rowBorderTops }),
  );
  const pillOk = rows.pills.every((p) =>
    p.status === 'ready'
      ? p.text.includes('可接受新任务') && p.color === rows.addColor && p.hasSvg
      : p.text.length > 0 && p.color === rows.delColor && p.hasSvg,
  );
  const readyPills = rows.pills.filter((p) => p.status === 'ready').length;
  const badPills = rows.pills.length - readyPills;
  results.push(
    ok('A6', '每行有状态胶囊（图标+文字）：可用=--sig-add，不可用=--sig-del（不可用行存在时必验红态）',
      pillOk && rows.pills.length === 4 && readyPills >= 1,
      { readyPills, badPills, pills: rows.pills.map((p) => `${p.status}:${p.text}:${p.color}`) }),
  );
  results.push(
    ok('A7', '唯一一条共享能力注释；每行 chip ≤2',
      rows.sharedNotes === 1 && rows.chipsPerRow.every((n) => n <= 2),
      { sharedNotes: rows.sharedNotes, chipsPerRow: rows.chipsPerRow }),
  );
  const quotaBars = rows.quotas.filter((q2) => q2.barH !== null);
  const quotaOk =
    quotaBars.every((q2) => q2.barH === 6 && q2.role === 'progressbar' && q2.hasValueMax) &&
    rows.quotas.filter((q2) => q2.status === 'quota_blocked' && Number(q2.valueNow) < 100).every((q2) => q2.contradiction);
  results.push(
    ok('A8', '额度条 6px + role=progressbar；额度耗尽但读数<100% 时有诚实说明',
      quotaOk,
      rows.quotas),
  );
  const alerts = rows.alerts.filter((a) => a !== null);
  const unavailableRows = rows.pills.filter((p) => p.status !== 'ready').length;
  results.push(
    ok('A9', '不可用行的告警框：3px 左条 + 内含 .btn 动作按钮（全部可用时跳过并记录）',
      unavailableRows === 0 ? alerts.length === 0 : alerts.length === unavailableRows && alerts.every((a) => a.borderLeft === '3px' && a.hasBtn && a.btnText.length > 0),
      unavailableRows === 0 ? { skipped: 'all engines ready in this run' } : alerts),
  );
  const detailsClosed = rows.details.every((d) => d.exists && d.open === false);
  // Expand the first details and confirm the row width does not change.
  const expand = await evalIn(
    cdp,
    `const row = q('[data-engine-row]');
     const before = Math.round(rect(row).width);
     const d = q('details.engine-details', row);
     d.open = true;
     const after = Math.round(rect(row).width);
     const listCols = q('.engine-details__list', d) ? cs(q('.engine-details__list', d)).gridTemplateColumns : null;
     d.open = false;
     return { before, after, listCols };`,
  );
  results.push(
    ok('A10', '详情默认收起；展开后行宽不变（±1px），详情为 96px 标签列两列 dl',
      detailsClosed && Math.abs(expand.before - expand.after) <= 1 && expand.listCols !== null && expand.listCols.startsWith('96px'),
      { detailsClosed, ...expand }),
  );

  const readonly = await evalIn(
    cdp,
    `const d = q('details.v6-engines-readonly-details');
     if (!d) return { exists: false };
     const rows = qa('[data-integration-row]', d);
     return {
       exists: true,
       open: d.open,
       summary: q('summary', d)?.textContent.trim() ?? '',
       rows: rows.map((r) => ({ text: r.textContent.trim().slice(0, 80), pill: q('.v6-status-pill', r)?.textContent.trim() ?? '' })),
     };`,
  );
  results.push(
    ok('A11', '本地集成探测：details 默认收起，含 2 行且每行有状态文字',
      readonly.exists && readonly.open === false && readonly.rows.length === 2 && readonly.rows.every((r) => r.pill.length > 0),
      readonly),
  );
}

/* ── B. Roster ────────────────────────────────────────────────────────── */

async function rosterChecks(cdp, expect, results) {
  const layout = await evalIn(
    cdp,
    `const split = q('.roster-split-view');
     const list = q('.roster-list-column');
     const detail = q('.roster-detail-column');
     const filter = q('#roster-filter-input');
     const rows = qa('.roster-role-row');
     const sections = qa('[data-settings-group]');
     return {
       overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
       splitCols: cs(split).gridTemplateColumns,
       listWidth: Math.round(rect(list).width),
       detailWidth: Math.round(rect(detail).width),
       splitChildren: Array.from(split.children).length,
       filterExists: Boolean(filter),
       filterAria: filter?.getAttribute('aria-label') ?? null,
       rowCount: rows.length,
       sections: sections.map((s) => s.getAttribute('data-settings-group')),
       groupBorders: sections.map((s) => { const g = q('.v6-set-group', s); return g ? { border: cs(g).borderTopWidth, radius: Math.round(num(cs(g).borderTopLeftRadius)) } : null; }),
     };`,
  );
  results.push(
    ok('B1', '角色工坊两栏：列表 280px + 详情自适应，无第三栏，零横向溢出',
      layout.overflowX <= 0 &&
        layout.splitCols.startsWith(`${expect.roster.listWidth}px`) &&
        Math.abs(layout.listWidth - expect.roster.listWidth) <= 1 &&
        layout.detailWidth >= expect.roster.minDetailWidth &&
        layout.splitChildren === 2,
      layout),
  );

  // B2: real typing into the filter input.
  const filterBox = await evalIn(
    cdp,
    `const el = q('#roster-filter-input');
     el.scrollIntoView({ block: 'center' });
     const r = rect(el);
     return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`,
  );
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: filterBox.x, y: filterBox.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: filterBox.x, y: filterBox.y, button: 'left', clickCount: 1 });
  await sleep(200);
  await cdp.send('Input.insertText', { text: 'codex' });
  await sleep(400);
  const afterFilter = await evalIn(
    cdp,
    `const input = q('#roster-filter-input');
     const rows = qa('.roster-role-row');
     return { value: input.value, count: rows.length, texts: rows.map((r) => r.textContent.trim().slice(0, 40)) };`,
  );
  await evalIn(
    cdp,
    `const input = q('#roster-filter-input');
     const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
     setter.call(input, '');
     input.dispatchEvent(new Event('input', { bubbles: true }));
     input.blur();
     return true;`,
  );
  await sleep(300);
  results.push(
    ok('B2', '角色列表有过滤输入框（aria-label=搜索角色），输入 codex 后列表收窄且只留匹配项，清空可恢复',
      layout.filterExists &&
        layout.filterAria === '搜索角色' &&
        afterFilter.value === 'codex' &&
        afterFilter.count >= 1 &&
        afterFilter.count < layout.rowCount &&
        afterFilter.texts.every((t) => /codex/i.test(t)),
      { before: layout.rowCount, after: afterFilter.count, value: afterFilter.value }),
  );

  results.push(
    ok('B3', '详情表单分 4 组（身份与引擎 / 能力与范围 / 人设与备忘 / 信任档位），每组为 inset group',
      layout.sections.length === 4 &&
        layout.sections.join(',') === 'identity,capability,persona,trust' &&
        layout.groupBorders.every((g) => g !== null && g.border === '1px' && g.radius >= 10),
      { sections: layout.sections, groupBorders: layout.groupBorders }),
  );

  const controls = await evalIn(
    cdp,
    `const rows = qa('#roster-editor-form .v6-set-row');
     const info = rows.map((r) => {
       const label = q('.v6-set-row__label', r);
       const control = q('.v6-set-row__control', r);
       return { labelW: Math.round(rect(label).width), controlW: Math.round(rect(control).width), rowW: Math.round(rect(r).width) };
     });
     const btns = qa('#roster-editor-form .segmented-btn').map((b) => ({ text: b.textContent.trim(), sw: b.scrollWidth, cw: b.clientWidth, h: Math.round(rect(b).height) }));
     const selects = qa('#roster-editor-form select').map((s) => ({ id: s.id, w: Math.round(rect(s).width), sw: s.scrollWidth, cw: s.clientWidth }));
     return { info, btns, selects };`,
  );
  const minControl = Math.min(...controls.info.map((i) => i.controlW));
  results.push(
    ok('B4', '角色表单行上下堆叠：控件列 ≥ 420px；分段按钮不折行不裁切（scrollWidth ≤ clientWidth+1，高 ≤34px）',
      minControl >= expect.roster.minControlWidth &&
        controls.btns.every((b) => b.sw <= b.cw + 1 && b.h <= expect.roster.maxSegmentedHeight) &&
        controls.selects.every((s) => s.w >= 380),
      { minControl, btns: controls.btns, selects: controls.selects }),
  );

  const specialty = await evalIn(
    cdp,
    `const el = q('#roster-specialty-input');
     return { tag: el?.tagName ?? null, rows: el?.getAttribute('rows') ?? null, h: el ? Math.round(rect(el).height) : null };`,
  );
  results.push(
    ok('B5', '适用任务范围为多行 textarea（不再单行裁切）',
      specialty.tag === 'TEXTAREA' && (specialty.rows ?? 0) >= 2 && specialty.h >= 48,
      specialty),
  );

  const bar = await evalIn(
    cdp,
    `const bar = q('.roster-save-bar');
     if (!bar) return { exists: false };
     bar.scrollIntoView({ block: 'nearest' });
     const r = rect(bar);
     const st = cs(bar);
     return {
       exists: true,
       position: st.position,
       bottom: st.bottom,
       borderTop: st.borderTopWidth,
       bg: st.backgroundColor,
       rectBottom: Math.round(r.bottom),
       innerH: window.innerHeight,
       saveBtn: q('#btn-roster-save', bar)?.textContent.trim() ?? '',
       saveDisabled: q('#btn-roster-save', bar)?.disabled ?? null,
     };`,
  );
  results.push(
    ok('B6', '底部动作条 position:sticky / bottom:0 / 有 border-top，且首屏无需滚动即可见（bottom ≤ innerHeight+1）',
      bar.exists && bar.position === 'sticky' && bar.bottom === '0px' && num(bar.borderTop) >= 1 && bar.rectBottom <= bar.innerH + 1 && bar.saveBtn.length > 0,
      bar),
  );

  const danger = await evalIn(
    cdp,
    `const bar = q('.roster-save-bar');
     const del = qa('button', bar).find((b) => b.textContent.includes('删除角色'));
     const head = q('.roster-editor-head');
     const disableBtn = qa('button', head).find((b) => b.textContent.includes('停用角色') || b.textContent.includes('启用角色'));
     return {
       deleteCls: del?.className ?? null,
       disableCls: disableBtn?.className ?? null,
       disableText: disableBtn?.textContent.trim() ?? null,
     };`,
  );
  results.push(
    ok('B7', '破坏性操作分级：删除角色与停用角色带 btn--danger（启用为次级）',
      (danger.deleteCls ?? '').includes('btn--danger') &&
        ((danger.disableText === '停用角色' && (danger.disableCls ?? '').includes('btn--danger')) ||
          (danger.disableText === '启用角色' && !(danger.disableCls ?? '').includes('btn--danger'))),
      danger),
  );

  // B9: at maximum scroll the sticky bar must sit below the last form field (no permanent occlusion).
  const overlap = await evalIn(
    cdp,
    `const shell = q('.settings-shell');
     let scroller = shell;
     while (scroller && scroller.scrollHeight <= scroller.clientHeight) scroller = scroller.parentElement;
     (scroller || document.scrollingElement).scrollTop = 999999;
     await new Promise((r) => setTimeout(r, 300));
     return await (async () => {
       const bar = q('.roster-save-bar');
       const last = q('[data-settings-group="trust"]');
       const lastRow = last ? q('.v6-set-row', last) : null;
       const hint = last ? q('.v6-set-row__hint', last) : null;
       return {
         scroller: scroller ? (scroller.className || scroller.tagName).toString().slice(0, 40) : null,
         barTop: bar ? Math.round(rect(bar).top) : null,
         lastRowBottom: lastRow ? Math.round(rect(lastRow).bottom) : null,
         hintBottom: hint ? Math.round(rect(hint).bottom) : null,
         hintVisible: hint ? rect(hint).bottom <= rect(bar).top + 1 : null,
       };
     })();`,
  );
  results.push(
    ok('B9', '滚到底时粘性动作条不与末尾表单内容重叠（信任档位说明完整可见）',
      overlap.hintVisible === true && overlap.lastRowBottom <= overlap.barTop + 1,
      overlap),
  );

  // B8: select a codex-bound role (quota_blocked engine) to surface the engine alert, then restore.
  const alertInfo = await evalIn(
    cdp,
    `const rows = qa('.roster-role-row');
     const target = rows.find((r) => r.querySelector('.roster-role-row__warn'));
     if (!target) return { skipped: true };
     target.click();
     return { clicked: target.getAttribute('data-agent-id') };`,
  );
  await sleep(900);
  const alert = await evalIn(
    cdp,
    `const a = q('.roster-engine-alert');
     if (!a) return { exists: false };
     return {
       exists: true,
       hasIcon: Boolean(q('svg', a)),
       title: q('.roster-engine-alert__title', a)?.textContent.trim() ?? '',
       detail: q('.roster-engine-alert__detail', a)?.textContent.trim() ?? '',
       buttons: qa('button', a).map((b) => b.textContent.trim()),
     };`,
  );
  results.push(
    ok('B8', '引擎不可用横幅：图标 + 标题 + 说明 + 2 个动作按钮（前往引擎 / 切至可用引擎）',
      alertInfo.skipped ? true : alert.exists && alert.hasIcon && alert.title.length > 0 && alert.detail.length > 0 && alert.buttons.length === 2,
      alertInfo.skipped ? { skipped: 'no role bound to an unavailable engine in this run' } : alert),
  );
  // Restore selection to the first role for subsequent runs/screenshots.
  await evalIn(cdp, `const rows = qa('.roster-role-row'); rows[0]?.click(); return true;`);
  await sleep(600);
}

/* ── C. General ───────────────────────────────────────────────────────── */

async function generalChecks(cdp, expect, results) {
  const data = await evalIn(
    cdp,
    `const sections = qa('[data-settings-group]');
     const titles = sections.map((s) => q('.v6-set-section__title', s)?.textContent.trim() ?? '');
     const groups = sections.map((s) => { const g = q('.v6-set-group', s); return g ? { border: cs(g).borderTopWidth, radius: Math.round(num(cs(g).borderTopLeftRadius)) } : null; });
     const opts = qa('.general-theme-option');
     const rows = qa('.general-shortcut-row');
     const descX = rows.map((r) => Math.round(rect(r.children[1]).left));
     const kbdW = rows.map((r) => Math.round(rect(r.children[0]).width));
     const text = q('.settings-shell').innerText;
     return {
       overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
       titles,
       groups,
       themeOpts: opts.map((o) => ({ text: o.textContent.trim().split('\\n')[0], w: Math.round(rect(o).width) })),
       descX,
       kbdW,
       text,
     };`,
  );
  results.push(
    ok('C1', '通用页 3 个分组（外观 / 快捷键 / 版本），区标题在分组外，分组为 1px 描边 + 圆角 token',
      data.titles.join(',') === '外观,快捷键,版本' && data.groups.every((g) => g !== null && g.border === '1px' && g.radius >= 10),
      { titles: data.titles, groups: data.groups }),
  );
  const widths = data.themeOpts.map((o) => o.w);
  results.push(
    ok('C2', '主题分段 3 项等宽（±1px），选项文案不含动态「当前」',
      data.themeOpts.length === 3 &&
        Math.max(...widths) - Math.min(...widths) <= expect.general.themeOptionWidthSpread &&
        data.themeOpts.every((o) => !o.text.includes('当前')),
      data.themeOpts),
  );
  const spread = Math.max(...data.descX) - Math.min(...data.descX);
  results.push(
    ok('C3', '快捷键说明起始 x 极差 ≤1px；键帽列等宽（固定 200px 列）',
      spread <= expect.shortcuts.maxDescriptionXSpread && Math.max(...data.kbdW) - Math.min(...data.kbdW) <= 1,
      { descX: data.descX, spread, kbdW: data.kbdW }),
  );
  const jargon = ['本轮', '不占首屏', '来自本地守护进程'].filter((w) => data.text.includes(w));
  results.push(
    ok('C4', '通用页无开发术语（本轮 / 不占首屏 / 来自本地守护进程）',
      jargon.length === 0,
      { found: jargon }),
  );
}

/* ── D. Global ────────────────────────────────────────────────────────── */

async function collectTypography(cdp, expect, state, section) {
  const res = await evalIn(
    cdp,
    `const all = qa('.settings-shell *');
     const small = [];
     const faded = [];
     for (const el of all) {
       const hasOwnText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
       if (!hasOwnText) continue;
       const s = cs(el);
       const fs = num(s.fontSize);
       if (fs < ${expect.minFontSize}) small.push({ section: '${section}', text: el.textContent.trim().slice(0, 24), fs });
       const disabled = el.closest('button')?.disabled === true || el.closest('fieldset')?.disabled === true;
       if (!disabled && num(s.opacity) < ${expect.minTextOpacity}) faded.push({ section: '${section}', text: el.textContent.trim().slice(0, 24), op: s.opacity });
     }
     return { small, faded };`,
  );
  state.small.push(...res.small);
  state.faded.push(...res.faded);
}

async function globalChecks(cdp, expect, results, report, state) {
  results.push(
    ok('D1', '设置页所有可见文本字号 ≥13px（三页全量扫描）', state.small.length === 0, state.small.slice(0, 10)),
  );
  results.push(
    ok('D2', '非禁用文本节点 opacity ≥ 0.55（三页全量扫描）', state.faded.length === 0, state.faded.slice(0, 10)),
  );
}

async function postEscChecks(results, report) {
  results.push(
    ok('D3', '全流程零 console.error / 未捕获异常',
      (report.consoleErrors?.length ?? 0) === 0 && (report.exceptions?.length ?? 0) === 0,
      { consoleErrors: report.consoleErrors ?? [], exceptions: report.exceptions ?? [] }),
  );
  results.push(
    ok('D4', 'Esc 从设置返回进入前的来源视图',
      report.afterEscActiveView !== null && report.afterEscActiveView !== 'settings',
      { afterEsc: report.afterEscActiveView }),
  );
}

async function keyboardCheck(cdp, results) {
  // Deterministic start: really click the first tab so the keyboard traversal begins there.
  await cdp.clickSelector('#settings-tab-engines');
  await sleep(500);
  const before = await evalIn(cdp, `const active = q('.settings-category-tab.is-active');
     return { activeId: active?.id ?? null, panel: q('[role=tabpanel]')?.id ?? null };`);
  // Put the keyboard focus on the first tab (the engines tab), then press ArrowDown for real.
  const focused = await evalIn(cdp, `const t = q('#settings-tab-engines');
     t.focus();
     return { focusedId: document.activeElement?.id ?? null, guard: Boolean(q('#unsaved-changes-dialog')) };`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 });
  const samples = [];
  for (const wait of [60, 140, 300, 600]) {
    await sleep(wait);
    samples.push(await evalIn(cdp, `const active = q('.settings-category-tab.is-active');
       return { t: ${wait}, activeId: active?.id ?? null, focusedId: document.activeElement?.id ?? null, panel: q('[role=tabpanel]')?.id ?? null, guard: Boolean(q('#unsaved-changes-dialog')) };`));
  }
  const last = samples[samples.length - 1];
  results.push(
    ok('D5', '分类 tab 支持 ArrowDown 切换，选中项与焦点同步跟随',
      before.activeId === 'settings-tab-engines' && last.activeId === 'settings-tab-roster' && last.focusedId === 'settings-tab-roster' && last.panel === 'settings-panel-roster',
      { before, focused, samples }),
  );
}

async function narrowCheck(cdp, results) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 820, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
  const narrow = await evalIn(
    cdp,
    `const tabs = q('.settings-category-tabs');
     return {
       tabsDir: cs(tabs).flexDirection,
       overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
       shellDisplay: cs(q('.settings-shell')).display,
     };`,
  );
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await sleep(400);
  results.push(
    ok('D7', '1180×820 紧凑视口：分类导航仍为竖排（≥861px 不折叠），零横向溢出',
      narrow.tabsDir === 'column' && narrow.overflowX <= 0,
      narrow),
  );
  // 860px breakpoint: horizontal tabs.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 820, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
  const small = await evalIn(
    cdp,
    `const tabs = q('.settings-category-tabs');
     return {
       tabsDir: cs(tabs).flexDirection,
       overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
     };`,
  );
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await sleep(400);
  results.push(
    ok('D7b', '≤860px：分类导航切顶横排，零横向溢出',
      small.tabsDir === 'row' && small.overflowX <= 0,
      small),
  );
}

async function darkThemeCheck(cdp, results) {
  const dark = await evalIn(
    cdp,
    `const html = document.documentElement;
     const shell = q('.settings-shell');
     const group = q('.settings-shell .v6-set-group');
     const pill = q('.settings-shell .v6-status-pill');
     return {
       theme: html.getAttribute('data-theme'),
       bg: cs(shell).backgroundColor,
       groupBg: group ? cs(group).backgroundColor : null,
       groupBorder: group ? cs(group).borderTopColor : null,
       text: cs(q('.settings-shell h2')).color,
       overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
       pillBg: pill ? cs(pill).backgroundColor : null,
     };`,
  );
  results.push(
    ok('D6', '暗色主题下结构断言成立：data-theme=dark、分组为深色 surface、零横向溢出',
      dark.theme === 'dark' && dark.groupBg === 'rgb(30, 33, 39)' && dark.overflowX <= 0 && dark.bg === 'rgb(17, 19, 23)',
      dark),
  );
}

/**
 * Runs the checks that belong to the section that is currently visible.
 * Called by settings-e2e.mjs right after the section metrics + screenshots were captured.
 */
export async function runSectionPlanChecks({ cdp, section, plan, theme, results, state }) {
  if (section === 'engines') await enginesChecks(cdp, plan.expect, results);
  if (section === 'roster') await rosterChecks(cdp, plan.expect, results);
  if (section === 'general') await generalChecks(cdp, plan.expect, results);
  await collectTypography(cdp, plan.expect, state, section);
}

export async function runGlobalPlanChecks({ cdp, plan, theme, report, results, state }) {
  await globalChecks(cdp, plan.expect, results, report, state);
  if (theme === 'dark') {
    await darkThemeCheck(cdp, results);
  } else {
    await narrowCheck(cdp, results);
    await keyboardCheck(cdp, results);
  }
}

export async function runPostEscPlanChecks({ results, report }) {
  await postEscChecks(results, report);
}

export function summarizePlanResults(results) {
  const failed = results.filter((r) => !r.ok);
  return {
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    failures: failed.map((f) => ({ id: f.id, title: f.title, detail: f.detail })),
  };
}
