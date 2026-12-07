/* Agent-Delegate v4 — Interactive Studio Controller: Live Receipt Flip, Shimmer Streaming, Half-Screen Split & Standards Fallbacks */
(function (global) {
  'use strict';

  const { icon } = global.Icons;
  const WR = global.WorkbenchRenderer;
  const VR = global.ViewsRenderer;
  const { esc, splitPath } = WR;

  const state = JSON.parse(JSON.stringify(global.INITIAL_STATE));

  let activeRunTimer = null;
  let pendingHandoffSessionId = null;

  /* ==========================================================================
     1. Modern Web Guidance: Theme State Machine (dark-mode-toggle)
     ========================================================================== */
  const osDarkMq = window.matchMedia('(prefers-color-scheme: dark)');

  function getOsTheme() {
    return osDarkMq.matches ? 'dark' : 'light';
  }

  function getStoredTheme() {
    try {
      const v = localStorage.getItem('color-scheme');
      return v === 'light' || v === 'dark' ? v : null;
    } catch {
      return null;
    }
  }

  function applyColorScheme(stored) {
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.content = stored || 'light dark';
    if (stored) {
      document.documentElement.setAttribute('data-theme', stored);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }

  function toggleTheme() {
    const stored = getStoredTheme();
    const rendered = stored || getOsTheme();
    const target = rendered === 'dark' ? 'light' : 'dark';
    const osTheme = getOsTheme();

    let nextStored = null;
    if (target !== osTheme) {
      nextStored = target;
      try { localStorage.setItem('color-scheme', nextStored); } catch {}
    } else {
      try { localStorage.removeItem('color-scheme'); } catch {}
    }
    applyColorScheme(nextStored);
    showToast(nextStored
      ? `已切换至${nextStored === 'dark' ? '碳黑暗色模式 (#09090B)' : '画布亮色模式 (#FFFFFF)'}`
      : `已恢复跟随系统外观（当前${osTheme === 'dark' ? '暗色' : '亮色'}）`);
  }

  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme') applyColorScheme(getStoredTheme());
  });

  /* ==========================================================================
     2. Modern Web Guidance: Top-layer Exit Fallback, closedby Fallback & Anchor Fallback
     ========================================================================== */
  let supportsDisplayTransition;
  function canTransitionDisplay() {
    if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
    if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
      return false;
    }
    const probe = document.createElement('div');
    probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    document.body.appendChild(probe);
    getComputedStyle(probe).display;
    probe.style.display = 'none';
    supportsDisplayTransition = getComputedStyle(probe).display === 'block';
    probe.remove();
    return supportsDisplayTransition;
  }

  function supportsTopLayerExit() {
    return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
  }

  async function closeTopLayerDialog(dialog) {
    if (!dialog || !dialog.open) return;
    if (!supportsTopLayerExit()) {
      dialog.setAttribute('data-closing', '');
      const animations = dialog.getAnimations ? dialog.getAnimations({ subtree: true }) : [];
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map((a) => a.finished)),
          new Promise((r) => setTimeout(r, 400))
        ]);
      }
      if (!dialog.hasAttribute('data-closing')) return;
      dialog.removeAttribute('data-closing');
    }
    dialog.close();
  }

  function wireDialogFallbacks() {
    document.querySelectorAll('dialog').forEach((dialog) => {
      dialog.addEventListener('cancel', (ev) => {
        if (!supportsTopLayerExit()) {
          ev.preventDefault();
          closeTopLayerDialog(dialog);
        }
      });

      if (!('closedBy' in HTMLDialogElement.prototype)) {
        dialog.addEventListener('click', (event) => {
          if (event.target !== dialog) return;
          const rect = dialog.getBoundingClientRect();
          const inside =
            rect.top <= event.clientY &&
            event.clientY <= rect.top + rect.height &&
            rect.left <= event.clientX &&
            event.clientX <= rect.left + rect.width;
          if (!inside) closeTopLayerDialog(dialog);
        });
      }
    });
  }

  /* Precision Fallback Positioning for Popovers when CSS position-area is unavailable */
  let lastPopoverTrigger = null;
  function wirePopoverAnchorFallback() {
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[popovertarget]');
      if (btn) lastPopoverTrigger = btn;
    }, true);

    if (window.CSS?.supports?.('position-area: block-end')) return;

    document.querySelectorAll('[popover]').forEach((pop) => {
      pop.addEventListener('toggle', (ev) => {
        if (ev.newState !== 'open' || !lastPopoverTrigger) return;
        const tRect = lastPopoverTrigger.getBoundingClientRect();
        const pRect = pop.getBoundingClientRect();
        const isAbove = pop.classList.contains('pop-above') || pop.classList.contains('pop-above-end');
        const alignEnd = pop.classList.contains('pop-above-end') || pop.classList.contains('pop-below-end');

        let top = isAbove ? (tRect.top - pRect.height - 6) : (tRect.bottom + 6);
        if (top < 8) top = tRect.bottom + 6;
        if (top + pRect.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - pRect.height - 8);

        let left = alignEnd ? (tRect.right - pRect.width) : tRect.left;
        left = Math.max(8, Math.min(left, window.innerWidth - pRect.width - 8));

        pop.style.position = 'fixed';
        pop.style.margin = '0';
        pop.style.top = `${Math.round(top)}px`;
        pop.style.left = `${Math.round(left)}px`;
        pop.style.right = 'auto';
        pop.style.bottom = 'auto';
      });
    });
  }

  function hideOpenPopovers() {
    document.querySelectorAll('[popover]').forEach((p) => {
      try {
        if (p.matches(':popover-open')) p.hidePopover();
      } catch {}
    });
  }

  /* ==========================================================================
     3. Toast Notifications
     ========================================================================== */
  function showToast(message) {
    const stack = document.getElementById('toast-stack');
    const el = document.createElement('div');
    el.className = 'toast';
    el.innerHTML = `<span class="status-dot status-dot--ok"></span><span>${esc(message)}</span>`;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  /* ==========================================================================
     4. Master Render Cycle
     ========================================================================== */
  function renderStaticIcons() {
    document.getElementById('btn-toggle-sidebar').innerHTML = icon('sidebar');
    document.getElementById('btn-toggle-diff').innerHTML = icon('panelRight');
    document.getElementById('icon-cmd-search').innerHTML = icon('search');
    document.getElementById('icon-top-wt').innerHTML = icon('worktree');
    document.getElementById('icon-theme-moon').innerHTML = icon('moon');
    document.getElementById('icon-theme-sun').innerHTML = icon('sun');

    document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
      if (btn.classList.contains('btn--icon')) btn.innerHTML = icon('close');
    });
  }

  /* Smart Auto-Collapse Right Diff Pane: collapsed on empty threads & pure RFC rooms, expanded on active diff threads */
  function applySmartDiffCollapse(ch) {
    if (!ch) return;
    const wsDiffs = state.diffs[ch.workspaceId] || {};
    const hasDiffs = Object.keys(wsDiffs).length > 0;
    state.diffPaneCollapsed = (ch.type === 'rfc' || ch.messages.length === 0 || !hasDiffs);
  }

  function syncDrawerClasses() {
    const sidebar = document.getElementById('left-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    sidebar.classList.toggle('is-collapsed', state.sidebarCollapsed);
    sidebar.classList.toggle('is-drawer-open', state.mobileDrawerOpen);
    backdrop.classList.toggle('is-open', state.mobileDrawerOpen);
  }

  function renderAll() {
    syncDrawerClasses();

    ['workspaces', 'sessions', 'settings'].forEach((v) => {
      const panel = document.getElementById(`view-${v}`);
      if (panel) panel.classList.toggle('is-inactive', state.activeView !== v);
    });

    WR.renderTopbar(state);
    WR.renderSidebar(state);

    if (state.activeView === 'workspaces') {
      WR.renderCenterHeader(state);
      WR.renderCenterStream(state);
      WR.renderComposer(state);
      WR.renderDiffPane(state);
    } else if (state.activeView === 'sessions') {
      VR.renderSessionsView(state);
    } else if (state.activeView === 'settings') {
      VR.renderSettingsView(state);
    }

    WR.renderPopovers(state);
  }

  /* ==========================================================================
     5. Live Turn Simulation (With Skeletal Shimmer + Live Receipt Verification Flip!)
     ========================================================================== */
  function startSimulatedTurn(promptText, extraAnchors) {
    const ch = WR.getChannel(state);
    const role = WR.getRole(state, state.selectedRoleId);
    const ws = WR.getWorkspace(state, ch.workspaceId);
    const vocab = WR.getVocab(ws);
    const now = new Date().toTimeString().slice(0, 5);

    if (state.directorMode && ch.type === 'rfc') {
      ch.messages.push({ id: 'm-' + Date.now(), sender: 'director', timestamp: now, text: promptText });
      state.composerText = '';
      state.directorMode = false;
      renderAll();
      scrollStreamBottom();
      showToast('已注入场外导演指令，下一轮质询将据此调整立场');
      return;
    }

    ch.messages.push({
      id: 'm-' + Date.now(),
      sender: 'user',
      timestamp: now,
      anchors: extraAnchors && extraAnchors.length ? [...extraAnchors] : undefined,
      text: promptText
    });

    state.composerText = '';
    state.composerAnchors = [];
    state.isRunning = true;

    const replyId = 'm-reply-' + Date.now();
    const isDelegated = role.canDelegate && promptText.length > 16 && ch.type !== 'rfc';

    const liveMsg = {
      id: replyId,
      sender: 'agent',
      roleId: role.id,
      model: state.sessionModelOverride || role.model,
      adapter: role.adapter,
      timestamp: now,
      stance: ch.type === 'rfc' ? '动态回应' : undefined,
      streamingSkeleton: true,
      workTrace: {
        collapsed: false,
        status: 'running',
        liveLine: state.activeScenarioId ? 'ScenarioAssembler 正在沙箱热挂载场景记忆与按需工具…' : '正在启动本地会话…',
        summary: '执行中',
        steps: [
          { kind: 'init', text: vocab.isOffice ? '建立本轮文档修订基线快照（原地目录保护）' : 'captureTurnSnapshot() -> git write-tree 运行前基线锁定' }
        ]
      },
      text: ''
    };
    ch.messages.push(liveMsg);
    renderAll();
    scrollStreamBottom();

    const phases = [
      {
        delay: 750,
        action: () => {
          liveMsg.workTrace.liveLine = 'Read: 正在核验场景挂载的技能与规范文件…';
          /* Live Receipt Verification Flip (Hero Loop #4 WOW moment!) */
          if (ch.contextReceipt && ch.contextReceipt.items) {
            const unverified = ch.contextReceipt.items.find((it) => it.status === 'mounted');
            if (unverified) {
              unverified.status = 'verified_used';
              unverified.evidence = `本轮执行中已真实读取/调用 (${now})，回执实时点亮`;
              liveMsg.workTrace.steps.push({ kind: 'verify', text: `ContextReceipt 已点亮 Verified: ${unverified.name}` });
              showToast(`回执已实时验证：模型刚刚调用了 ${unverified.name}`);
            } else {
              liveMsg.workTrace.steps.push({ kind: 'read', text: `Read ${vocab.isOffice ? 'q4-prd-v2.md' : 'packages/daemon/src/planner/worktree-manager.ts'}` });
            }
          }
        }
      },
      {
        delay: 1650,
        action: () => {
          liveMsg.workTrace.liveLine = isDelegated
            ? `派发子任务并实时同步右侧${vocab.paneTitle}…`
            : `直连应用增量修改并刷新右侧${vocab.paneTitle}…`;
          liveMsg.workTrace.steps.push({
            kind: 'edit',
            text: vocab.isOffice ? 'Edit q4-prd-v2.md (+3 -0)' : 'Edit packages/daemon/src/planner/worktree-manager.ts (+3 -0)'
          });
        }
      },
      {
        delay: 2450,
        done: true
      }
    ];

    let stepIdx = 0;
    function tick() {
      if (!state.isRunning) return;
      const p = phases[stepIdx++];
      if (!p) return;

      if (!p.done) {
        p.action();
        renderAll();
        scrollStreamBottom();
        activeRunTimer = setTimeout(tick, 880);
      } else {
        liveMsg.streamingSkeleton = false;
        liveMsg.workTrace.status = 'done';
        liveMsg.workTrace.collapsed = true;
        liveMsg.workTrace.summary = `已完成 · ${isDelegated ? '主控委派闭环' : '单进程直连'} · 已更新右侧${vocab.paneTitle}`;
        liveMsg.text = isDelegated
          ? `已完成针对「${promptText.slice(0, 48)}${promptText.length > 48 ? '…' : ''}」的增量修订与核验。已锁定运行前基线快照并实时刷新右侧 **${vocab.scopeLastTurn}**，你可以直接点击${vocab.keepLabel}/${vocab.revertLabel}或悬停行号添加批注返工。`
          : `已通过 **${role.name}** 跳过规划器零开销直连完成修改，右侧 **${vocab.scopeWorkingTree}** 已实时同步。`;

        const targetFile = vocab.isOffice ? 'q4-prd-v2.md' : 'packages/daemon/src/planner/worktree-manager.ts';
        const diffEntry = state.diffs[ws.id]?.[targetFile];
        if (diffEntry) {
          diffEntry.added += 3;
          diffEntry.hunks[0].lines.push({
            type: 'add',
            oldNo: null,
            newNo: 231 + diffEntry.hunks[0].lines.length,
            text: vocab.isOffice
              ? `- [本轮修订] ${promptText.slice(0, 46).replace(/\n/g, ' ')}`
              : `    // [Live Turn] ${promptText.slice(0, 44).replace(/\n/g, ' ')}`
          });
          liveMsg.changedFiles = [{ path: targetFile, added: 3, removed: 0, role: role.monogram, status: 'modified' }];
          state.focusedDiffFile = targetFile;
          state.activeDiffScope = 'last_turn';
          state.diffPaneCollapsed = false;
        }

        state.isRunning = false;
        if (state.queuedMessages.length > 0) {
          const nextQ = state.queuedMessages.shift();
          renderAll();
          showToast('当前回合已完成，自动执行排队中的下一条指令');
          setTimeout(() => startSimulatedTurn(nextQ, []), 320);
          return;
        }
        renderAll();
        scrollStreamBottom();
        showToast(`执行完成，右侧${vocab.paneTitle}已刷新`);
      }
    }

    activeRunTimer = setTimeout(tick, phases[0].delay);
  }

  function scrollStreamBottom() {
    const sc = document.getElementById('center-stream');
    if (sc) sc.scrollTop = sc.scrollHeight;
  }

  function advanceRfcRound() {
    const ch = WR.getChannel(state);
    if (!ch || ch.type !== 'rfc') return;
    const now = new Date().toTimeString().slice(0, 5);
    const isOffice = ch.workspaceId === 'ws-q4-strategy';

    ch.messages.push({
      id: 'rfc-round-' + Date.now(),
      sender: 'agent',
      roleId: isOffice ? 'ag-sr' : 'ag-ar',
      stance: isOffice ? '风险边界审计' : '蓝军修订回应',
      model: 'claude-opus-5-5',
      adapter: 'claude-code',
      timestamp: now,
      rebuttalTarget: isOffice
        ? { author: 'DA #3', quote: '企业连续订阅满 12 个月后永久保留当期版本离线使用权' }
        : { author: 'BE #3 & SR #4', quote: '区分 stateless/session_scoped + 校验 X-Delegate-Run-Token' },
      text: isOffice
        ? '**风控采纳修订：建议采用“永久回退 + 本地签名证书”组合方案**\n\n赞同红军建议，永久回退许可可显著缓解采购对供应商锁定的顾虑；风控侧仅需明确离线证书绑定企业域名且零遥测回传。'
        : '**蓝军采纳双通道修订方案**\n\n接受红军与风险官边界约束：按 `statefulness` 切分无状态单例池与按 Worktree 隔离实例，并在 Hub 路由层强制校验 `X-Delegate-Run-Token` 与场景白名单。当前已具备锁定决议条件。'
    });
    renderAll();
    scrollStreamBottom();
    showToast('已推进新一轮红蓝交叉质询');
  }

  function synthesizeRfcConsensus() {
    const ch = WR.getChannel(state);
    if (!ch || ch.type !== 'rfc') return;
    const sc = WR.getScenario(state, ch.scenarioId);
    const isOffice = ch.workspaceId === 'ws-q4-strategy';

    ch.consensusLocked = true;
    ch.consensusCard = isOffice
      ? {
          title: '企业版采用“年度订阅 + 满 1 年永久回退离线许可”方案',
          scenarioName: sc ? sc.name : 'Q4 商业化方案与文档协同',
          decisions: [
            '个人开源版 $0 永久免费，完整开放 6 类本地 Agent 会话检索与场景动态装配',
            '企业版 $29/席位/月，连续订阅满 12 个月自动获得当期版本永久回退离线许可',
            '明确承诺 0 字节云端上传，支持金融/法务内网私有化资产镜像分发'
          ],
          excluded: '不包含云端算力中转抽成与强制在线联网校验',
          paths: ['q4-prd-v2.md', 'pricing-matrix.md']
        }
      : {
          title: 'Delegate MCP Hub 分层单例进程池与令牌白名单决议',
          scenarioName: sc ? sc.name : '桌面视觉升级与沙箱审计',
          decisions: [
            'stateless MCP 经 /api/v1/mcp/hub?tools=on-demand 共享单例，空闲 10 分钟 SIGTERM 回收',
            'session_scoped MCP 按 worktreeId 隔离独立子进程，任务退出即由进程树监管器收割',
            'Hub 强制校验 X-Delegate-Run-Token 与当前业务场景 enabledTools 白名单，防止跨场景越权'
          ],
          excluded: '本阶段不引入跨主机远程 MCP 代理',
          paths: ['packages/daemon/src/services/mcp-hub-router.ts', 'packages/daemon/src/sandbox/scenario-assembler.ts']
        };
    renderAll();
    scrollStreamBottom();
    showToast('已收敛分歧并生成 CONSENSUS LOCKED 决议卡');
  }

  function handoffRfcToPlanner() {
    const ch = WR.getChannel(state);
    if (!ch || !ch.consensusCard) return;
    const ws = WR.getWorkspace(state, ch.workspaceId);
    const newId = 'ch-from-rfc-' + Date.now();
    const isOffice = ws.kind === 'folder';
    const plannerId = isOffice ? 'ag-pm' : 'ag-mp';
    const now = new Date().toTimeString().slice(0, 5);

    state.channels.unshift({
      id: newId,
      workspaceId: ws.id,
      type: 'thread',
      title: `落地：${ch.consensusCard.title.slice(0, 22)}`,
      modeLabel: '决议转交',
      roleId: plannerId,
      isolationMode: isOffice ? 'local' : 'worktree',
      scenarioId: ch.scenarioId,
      updatedAt: '刚刚',
      delegation: {
        planId: 'plan-rfc-' + String(Date.now()).slice(-2),
        title: ch.consensusCard.title,
        tier: isOffice ? '协同分工' : 'Tier-2',
        status: 'running',
        subtasks: [
          {
            id: 'R-01',
            title: isOffice ? '更新 PRD 商业化章节与离线回退条款' : '实现 MCP Hub 分层进程池与 10m 冷回收',
            roleId: isOffice ? 'ag-pm' : 'ag-be',
            adapter: isOffice ? 'claude-code' : 'codex',
            model: isOffice ? 'claude-opus-5-5' : 'gpt-5.3-codex',
            worktree: isOffice ? '本地文档目录' : 'wt-task-rfc-01',
            status: 'running',
            stageText: '执行中',
            allowPaths: ch.consensusCard.paths,
            verifyCmd: isOffice ? '口径一致性检查' : 'pnpm --filter @agent-delegate/daemon test'
          },
          {
            id: 'R-02',
            title: isOffice ? '法务合规条款交叉校验' : 'X-Delegate-Run-Token 白名单越权测试',
            roleId: isOffice ? 'ag-da' : 'ag-sr',
            adapter: isOffice ? 'pi' : 'claude-code',
            model: isOffice ? 'openai/gpt-5.2-codex' : 'claude-sonnet-5-5',
            worktree: isOffice ? '本地文档目录' : 'wt-task-rfc-02',
            status: 'queued',
            stageText: '等待 R-01',
            allowPaths: ch.consensusCard.paths,
            verifyCmd: 'pnpm -r test'
          }
        ]
      },
      contextReceipt: {
        runId: 'run-rfc-' + String(Date.now()).slice(-4),
        scenarioName: ch.consensusCard.scenarioName,
        driver: isOffice ? 'claude-code + pi' : 'claude-code + codex',
        items: [
          { type: 'memory', id: 'mem-rfc', name: 'CONSENSUS LOCKED 决议卡', sizeLabel: '1.9 KiB', target: '<sandbox>/rfc-briefing.md', status: 'verified_used', evidence: '已作为最高优契约注入主控与子角色' }
        ]
      },
      messages: [
        {
          id: 'm-rfc-in-' + Date.now(),
          sender: 'user',
          timestamp: now,
          text: `[来自评审室：${ch.title}]\n${ch.consensusCard.decisions.map((d) => '- ' + d).join('\n')}`
        },
        {
          id: 'm-rfc-plan-' + Date.now(),
          sender: 'agent',
          roleId: plannerId,
          model: 'claude-opus-5-5',
          adapter: 'claude-code',
          timestamp: now,
          workTrace: {
            collapsed: false,
            status: 'running',
            liveLine: `已承接评审决议与场景「${ch.consensusCard.scenarioName}」，正在推进 R-01…`,
            summary: '执行中',
            steps: [
              { kind: 'init', text: `Bidirectional link created to review room (${ch.id})` },
              { kind: 'mcp', text: 'propose_plan(2 subtasks) -> auto-dispatched' }
            ]
          },
          text: `已承接 **${ch.title}** 的锁定决议及业务场景 **${ch.consensusCard.scenarioName}**，拆解为 2 个子任务开始推进。`,
          showDelegationTable: true
        }
      ]
    });

    state.activeChannelId = newId;
    state.selectedRoleId = plannerId;
    state.activeScenarioId = ch.scenarioId;
    state.activeView = 'workspaces';
    state.splitActivePane = 'stream';
    renderAll();
    showToast('已一键转交主控并启动执行流水线');
  }

  /* ==========================================================================
     6. Modals
     ========================================================================== */
  function openImportWorkspaceDialog() {
    const dlg = document.getElementById('dlg-import-workspace');
    const body = document.getElementById('dlg-import-body');
    body.innerHTML = `
      <div class="secondary" style="font-size:13px;">
        仅需选定本地文件夹，后台自动探测 <code>.git</code>、当前分支、<code>AGENTS.md / CLAUDE.md</code> 与 <code>.worktreeinclude</code>；非 Git 办公文件夹自动启用原地读写与去 Git 化界面语言。
      </div>
      <div class="field">
        <label for="input-import-path">本地目录路径</label>
        <input id="input-import-path" class="mono" type="text" value="D:/project/pay-ledger-core">
      </div>
      <div class="stack-sm">
        <span class="muted" style="font-size:13px;">快速示例目录：</span>
        <div class="flex-row" style="flex-wrap:wrap;">
          <button type="button" class="btn btn--sm" data-action="fill-import-path" data-path="D:/project/pay-ledger-core">Git 仓库：pay-ledger-core</button>
          <button type="button" class="btn btn--sm" data-action="fill-import-path" data-path="D:/Documents/2027-年度财务与法务审阅">办公目录：2027-年度财务与法务审阅</button>
        </div>
      </div>
      <div id="import-probe-preview" class="code-block">探测预览：检测到 .git (main) · AGENTS.md · .worktreeinclude · 默认目录级智能沙箱</div>
    `;
    dlg.showModal();
  }

  function openBriefingHandoffDialog(sessionId) {
    const s = state.nativeSessions.find((x) => x.id === sessionId);
    if (!s) return;
    pendingHandoffSessionId = sessionId;
    const dlg = document.getElementById('dlg-handoff');
    const body = document.getElementById('dlg-handoff-body');
    const b = s.briefing;

    body.innerHTML = `
      <div class="flex-between">
        <span class="alert-pill alert-pill--accent mono">确定性抽取 ${esc(b.sizeLabel)} 交接简报</span>
        <span class="muted" style="font-size:13px;">来源：${esc(s.sourceLabel)} · 避免全量日志上下文膨胀</span>
      </div>
      <div class="code-block" style="white-space:pre-wrap;"># 任务目标
${esc(b.objective)}

# 已变更与已读文件
${b.changedFiles.map((f) => '- ' + esc(f)).join('\n')}

# 关键推理结论与中断现场
${b.conclusions.map((c) => '- ' + esc(c)).join('\n')}

# 工作区实况核验提示
${esc(b.gitStatusHint)}</div>

      <div class="form-grid">
        <div class="field">
          <label for="handoff-target-role">接力目标角色</label>
          <select id="handoff-target-role">
            ${state.roster.map((r) => `<option value="${esc(r.id)}">${esc(r.monogram)} · ${esc(r.name)} (${esc(r.model)})</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="handoff-target-scenario">附加业务场景（可选）</label>
          <select id="handoff-target-scenario">
            <option value="">不附加场景</option>
            ${state.scenarios.map((sc) => `<option value="${esc(sc.id)}" ${sc.id === state.activeScenarioId ? 'selected' : ''}>${esc(sc.name)}</option>`).join('')}
          </select>
        </div>
      </div>
    `;
    dlg.showModal();
  }

  function openWorktreeGcDialog() {
    const dlg = document.getElementById('dlg-worktrees');
    const body = document.getElementById('dlg-wt-body');
    const ws = WR.getWorkspace(state, 'ws-agent-delegate');

    body.innerHTML = `
      <div class="secondary" style="font-size:13px;">
        隔离工作树统一采用 Detached HEAD 创建以杜绝同分支锁冲突，自动按 <code>.worktreeinclude</code> 拷贝本地未入库配置。默认保留最近 <strong>15 个</strong>已完成工作树，超限淘汰前自动写入快照可随时还原。
      </div>
      <div class="flex-between">
        <span class="mono" style="font-size:13px;">已托管槽位：<strong>${ws.worktreeCount} / ${ws.worktreeMax}</strong></span>
        <span class="muted mono" style="font-size:13px;">.worktreeinclude: ${esc(ws.worktreeInclude.join(', '))}</span>
      </div>
      <div class="meter-bar"><div class="meter-fill" style="width:${Math.round((ws.worktreeCount / ws.worktreeMax) * 100)}%"></div></div>

      <table class="data-table">
        <thead>
          <tr><th>工作树</th><th>HEAD</th><th>状态</th><th>操作</th></tr>
        </thead>
        <tbody>
          ${ws.snapshots.map((sn) => `
            <tr>
              <td class="mono" style="font-size:13px;">
                <div style="font-weight:500;">${esc(sn.name)}</div>
                <div class="muted">${esc(sn.roleTag)}</div>
              </td>
              <td class="mono muted" style="font-size:13px;">${esc(sn.branch)}</td>
              <td class="secondary">${esc(sn.age)} · ${sn.files} 文件</td>
              <td>
                ${sn.protected
                  ? '<span class="muted">受保护</span>'
                  : `<button type="button" class="btn btn--sm" data-action="restore-wt-snap" data-snap-name="${esc(sn.name)}">还原现场</button>`}
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
    dlg.showModal();
  }

  function openCommandPalette() {
    const dlg = document.getElementById('dlg-cmd');
    const body = document.getElementById('dlg-cmd-body');
    const commands = [
      { label: '返回 工作区对话', hint: 'Ctrl+1', action: 'go-view', val: 'workspaces' },
      { label: '打开 外部会话库 (FTS5)', hint: 'Ctrl+2', action: 'go-view', val: 'sessions' },
      { label: '设置 → 业务场景动态装配', hint: 'Ctrl+3', action: 'open-settings', val: 'scenarios' },
      { label: '设置 → 资产同步中心 (Skills · MCP · 记忆)', hint: '设置', action: 'open-settings', val: 'assets' },
      { label: '设置 → 角色工坊', hint: 'Ctrl+4', action: 'open-settings', val: 'roster' },
      { label: '设置 → 本地引擎体检', hint: 'Doctor', action: 'open-settings', val: 'engines' },
      { label: '切换 亮色 / 暗色外观', hint: 'Theme', action: 'cmd-theme', val: '' },
      { label: '零配置导入本地项目或办公目录', hint: 'Import', action: 'cmd-import', val: '' },
      { label: '打开 本地 MCP Hub 方案评审室', hint: '评审室', action: 'cmd-channel', val: 'ch-rfc-mcphub' },
      { label: '切换到 办公工作空间：Q4-产品战略与合规报告', hint: '办公', action: 'cmd-channel', val: 'ch-office-prd' }
    ];

    body.innerHTML = `
      <div class="search-box">
        ${icon('search')}
        <input id="cmd-palette-input" class="search-input" type="search" placeholder="输入命令、工作空间、会话或视图名称…" autofocus>
      </div>
      <div id="cmd-palette-list" class="stack-sm">
        ${commands.map((c) => `
          <button type="button" class="pop-item" data-cmd-action="${c.action}" data-cmd-val="${esc(c.val)}">
            <span>${esc(c.label)}</span>
            <kbd class="kbd">${esc(c.hint)}</kbd>
          </button>
        `).join('')}
      </div>
    `;
    dlg.showModal();

    const input = document.getElementById('cmd-palette-input');
    input?.addEventListener('input', () => {
      const q = input.value.trim().toLowerCase();
      body.querySelectorAll('#cmd-palette-list .pop-item').forEach((btn) => {
        btn.style.display = btn.textContent.toLowerCase().includes(q) ? 'flex' : 'none';
      });
    });
  }

  function openGenericDialog(mode, payload) {
    const dlg = document.getElementById('dlg-generic');
    const title = document.getElementById('dlg-generic-title');
    const body = document.getElementById('dlg-generic-body');
    const foot = document.getElementById('dlg-generic-foot');

    if (mode === 'new-scenario') {
      title.textContent = '新建业务场景';
      body.innerHTML = `
        <div class="field"><label for="sc-name">场景名称</label><input id="sc-name" type="text" placeholder="例如：数据仓库 SQL 迁移审查 / 季度经营复盘"></div>
        <div class="field"><label for="sc-badge">场景分类</label><input id="sc-badge" type="text" value="自定义场景"></div>
        <div class="field"><label for="sc-desc">适用说明</label><textarea id="sc-desc" placeholder="描述该场景激活时需追加的领域规范、按需 MCP 与角色技能…"></textarea></div>
      `;
      foot.innerHTML = `
        <button type="button" class="btn" data-close-dialog="dlg-generic">取消</button>
        <button type="button" class="btn btn--primary" data-action="confirm-new-scenario">创建业务场景</button>
      `;
    } else if (mode === 'new-roster') {
      title.textContent = '新建常驻角色';
      body.innerHTML = `
        <div class="form-grid">
          <div class="field"><label for="ag-name">角色名称</label><input id="ag-name" type="text" placeholder="例如：QA Engineer / 合同法务官"></div>
          <div class="field"><label for="ag-mono">双字母徽标</label><input id="ag-mono" class="mono" type="text" maxlength="2" value="QA"></div>
          <div class="field">
            <label for="ag-adapter">底层 CLI 驱动</label>
            <select id="ag-adapter">
              <option value="claude-code">Claude Code</option>
              <option value="codex">OpenAI Codex</option>
              <option value="opencode">OpenCode</option>
              <option value="pi">Pi Coding Agent</option>
            </select>
          </div>
          <div class="field">
            <label for="ag-delegate">角色调度层级</label>
            <select id="ag-delegate">
              <option value="0">专项直连角色（跳过规划器）</option>
              <option value="1">主控委派角色（canDelegate）</option>
            </select>
          </div>
        </div>
        <div class="field"><label for="ag-memo">角色职责与明文备忘卡</label><textarea id="ag-memo" placeholder="写明边界要求、验证规范与输出偏好…"></textarea></div>
      `;
      foot.innerHTML = `
        <button type="button" class="btn" data-close-dialog="dlg-generic">取消</button>
        <button type="button" class="btn btn--primary" data-action="confirm-new-roster">加入花名册</button>
      `;
    } else if (mode === 'conflict-merge') {
      const m = state.memoryBlocks.find((x) => x.id === payload);
      if (!m) return;
      title.textContent = `可视化双向合并：${m.title}`;
      body.innerHTML = `
        <div class="secondary" style="font-size:13px;">中央资产库与外部文件 <code>${esc(m.externalSource)}</code> 同时存在编辑（SHA-256 分叉），请选择合并方式：</div>
        <div class="diff-split-grid" style="border:1px solid var(--border-hairline);border-radius:var(--radius-sm);">
          <div style="padding:10px;border-right:1px solid var(--border-hairline);">
            <div class="muted mono" style="font-size:13px;margin-bottom:6px;">中央库 (~/.agent-delegate/library)</div>
            <pre style="margin:0;white-space:pre-wrap;">${esc(m.content)}</pre>
          </div>
          <div style="padding:10px;background:var(--diff-add-bg);">
            <div class="muted mono" style="font-size:13px;margin-bottom:6px;">外部修改 (${esc(m.externalSource)})</div>
            <pre style="margin:0;white-space:pre-wrap;">${esc(m.content + '\n- 支持企业自建内网镜像仓库分发技能包')}</pre>
          </div>
        </div>
      `;
      foot.innerHTML = `
        <button type="button" class="btn" data-close-dialog="dlg-generic">暂不处理</button>
        <button type="button" class="btn" data-action="resolve-conflict" data-memory-id="${esc(m.id)}" data-pick="central">以中央库覆盖</button>
        <button type="button" class="btn btn--primary" data-action="resolve-conflict" data-memory-id="${esc(m.id)}" data-pick="merge">保留双侧并同步</button>
      `;
    }
    dlg.showModal();
  }

  /* ==========================================================================
     7. Event Delegation, Resizable Splitter & Keyboard Shortcuts
     ========================================================================== */
  function bindEvents() {
    document.getElementById('btn-toggle-sidebar').addEventListener('click', () => {
      if (window.innerWidth <= 1023) {
        state.mobileDrawerOpen = !state.mobileDrawerOpen;
      } else {
        state.sidebarCollapsed = !state.sidebarCollapsed;
      }
      renderAll();
    });

    document.getElementById('sidebar-backdrop').addEventListener('click', () => {
      state.mobileDrawerOpen = false;
      syncDrawerClasses();
    });

    document.getElementById('btn-toggle-diff').addEventListener('click', () => {
      state.diffPaneCollapsed = !state.diffPaneCollapsed;
      renderAll();
    });
    document.getElementById('btn-toggle-theme').addEventListener('click', toggleTheme);
    document.getElementById('btn-cmd-palette').addEventListener('click', openCommandPalette);
    document.getElementById('btn-worktree-gc').addEventListener('click', openWorktreeGcDialog);

    document.getElementById('btn-confirm-import').addEventListener('click', () => {
      const pathVal = (document.getElementById('input-import-path')?.value || '').trim();
      if (!pathVal) return;
      const parts = pathVal.replace(/\\/g, '/').split('/').filter(Boolean);
      const name = parts[parts.length - 1] || 'new-workspace';
      const isOffice = pathVal.includes('Documents') || pathVal.includes('财务') || pathVal.includes('法务');
      const wsId = 'ws-' + Date.now();
      const chId = 'ch-' + Date.now();

      state.workspaces.push({
        id: wsId,
        name,
        path: pathVal,
        kind: isOffice ? 'folder' : 'git',
        branch: isOffice ? null : 'main',
        worktreeActive: isOffice ? null : 'wt-planner-init',
        worktreeCount: isOffice ? 0 : 1,
        worktreeMax: 15,
        detectedFiles: isOffice ? ['README.md'] : ['AGENTS.md', '.worktreeinclude'],
        worktreeInclude: isOffice ? [] : ['.env'],
        snapshots: []
      });

      state.channels.push({
        id: chId,
        workspaceId: wsId,
        type: 'thread',
        title: `${name} · 新工作流`,
        modeLabel: isOffice ? '文档修订' : '就绪',
        roleId: isOffice ? 'ag-pm' : 'ag-mp',
        isolationMode: isOffice ? 'local' : 'worktree',
        scenarioId: isOffice ? 'sc-office-q4' : 'sc-ui-sandbox',
        updatedAt: '刚刚',
        delegation: null,
        contextReceipt: null,
        messages: []
      });

      state.diffs[wsId] = {};
      state.activeWorkspaceId = wsId;
      state.activeChannelId = chId;
      state.isolationMode = isOffice ? 'local' : 'worktree';
      state.selectedRoleId = isOffice ? 'ag-pm' : 'ag-mp';
      state.activeView = 'workspaces';
      state.diffPaneCollapsed = true;
      state.mobileDrawerOpen = false;
      closeTopLayerDialog(document.getElementById('dlg-import-workspace'));
      renderAll();
      showToast(`已零配置导入 ${name}`);
    });

    document.getElementById('btn-confirm-handoff').addEventListener('click', () => {
      const s = state.nativeSessions.find((x) => x.id === pendingHandoffSessionId);
      if (!s) return;
      const targetRoleId = document.getElementById('handoff-target-role')?.value || 'ag-mp';
      const targetScId = document.getElementById('handoff-target-scenario')?.value || null;
      const r = WR.getRole(state, targetRoleId);
      const isOffice = s.cwd.includes('Documents');
      const targetWsId = isOffice ? 'ws-q4-strategy' : 'ws-agent-delegate';
      const newChId = 'ch-handoff-' + Date.now();
      const now = new Date().toTimeString().slice(0, 5);

      state.channels.unshift({
        id: newChId,
        workspaceId: targetWsId,
        type: 'thread',
        title: `简报接力：${s.title.slice(0, 22)}`,
        modeLabel: `转交 ${r.monogram}`,
        roleId: r.id,
        isolationMode: isOffice ? 'local' : 'worktree',
        scenarioId: targetScId,
        updatedAt: '刚刚',
        delegation: null,
        contextReceipt: {
          runId: 'run-ho-' + String(Date.now()).slice(-4),
          scenarioName: targetScId ? (WR.getScenario(state, targetScId)?.name || '自定义场景') : '会话简报接力',
          driver: r.adapter,
          items: [
            { type: 'memory', id: 'mem-briefing', name: `交接简报 (${s.briefing.sizeLabel})`, sizeLabel: s.briefing.sizeLabel, target: '<sandbox>/handoff-briefing.md', status: 'verified_used', evidence: `从 ${s.sourceLabel} 确定性抽取，避免全量历史膨胀` }
          ]
        },
        messages: [
          {
            id: 'm-ho-1',
            sender: 'user',
            timestamp: now,
            text: `[结构化简报接力 · 来源 ${s.sourceLabel}]\n目标：${s.briefing.objective}\n结论：\n${s.briefing.conclusions.map((c) => '- ' + c).join('\n')}`
          },
          {
            id: 'm-ho-2',
            sender: 'agent',
            roleId: r.id,
            model: r.model,
            adapter: r.adapter,
            timestamp: now,
            workTrace: {
              collapsed: true,
              status: 'done',
              summary: `已核验工作区实况与交接简报`,
              steps: [
                { kind: 'read', text: `Loaded ${s.briefing.sizeLabel} structured briefing from ${s.sourceLabel}` },
                { kind: 'bash', text: 'git status --short verified against briefing snapshot' }
              ]
            },
            text: `已接收来自 **${s.sourceLabel}** 的精简结构化简报（${s.briefing.sizeLabel}）并核验当前目录状态。原会话状态为 \`${s.endReason}\`，请确认是否立即由此接续推进。`
          }
        ]
      });

      state.activeWorkspaceId = targetWsId;
      state.activeChannelId = newChId;
      state.selectedRoleId = r.id;
      state.activeScenarioId = targetScId;
      state.activeView = 'workspaces';
      state.splitActivePane = 'stream';
      closeTopLayerDialog(document.getElementById('dlg-handoff'));
      renderAll();
      showToast(`已生成 ${s.briefing.sizeLabel} 简报并转交 ${r.name}`);
    });

    /* Click Delegation */
    document.addEventListener('click', (e) => {
      const closeBtn = e.target.closest('[data-close-dialog]');
      if (closeBtn) {
        closeTopLayerDialog(document.getElementById(closeBtn.dataset.closeDialog));
        return;
      }

      const cmdItem = e.target.closest('[data-cmd-action]');
      if (cmdItem) {
        const act = cmdItem.dataset.cmdAction;
        const val = cmdItem.dataset.cmdVal;
        closeTopLayerDialog(document.getElementById('dlg-cmd'));
        if (act === 'go-view') { state.activeView = val; renderAll(); }
        else if (act === 'open-settings') { state.activeView = 'settings'; state.settingsSection = val || 'scenarios'; renderAll(); }
        else if (act === 'cmd-theme') toggleTheme();
        else if (act === 'cmd-import') openImportWorkspaceDialog();
        else if (act === 'cmd-channel') {
          const ch = state.channels.find((c) => c.id === val);
          if (ch) {
            state.activeWorkspaceId = ch.workspaceId;
            state.activeChannelId = ch.id;
            state.activeView = 'workspaces';
            state.isolationMode = ch.isolationMode || 'worktree';
            state.activeScenarioId = ch.scenarioId ?? null;
            if (ch.roleId) state.selectedRoleId = ch.roleId;
            applySmartDiffCollapse(ch);
            renderAll();
          }
        }
        return;
      }

      const el = e.target.closest('[data-action]');
      if (!el) return;
      const action = el.dataset.action;

      switch (action) {
        case 'set-split-pane':
          state.splitActivePane = el.dataset.pane;
          renderAll();
          break;
        case 'select-workspace': {
          state.activeWorkspaceId = el.dataset.wsId;
          const firstCh = state.channels.find((c) => c.workspaceId === el.dataset.wsId);
          if (firstCh) {
            state.activeChannelId = firstCh.id;
            state.isolationMode = firstCh.isolationMode || 'local';
            state.activeScenarioId = firstCh.scenarioId ?? null;
            if (firstCh.roleId) state.selectedRoleId = firstCh.roleId;
            applySmartDiffCollapse(firstCh);
          }
          state.activeView = 'workspaces';
          state.mobileDrawerOpen = false;
          renderAll();
          break;
        }
        case 'select-channel': {
          const ch = state.channels.find((c) => c.id === el.dataset.channelId);
          if (ch) {
            state.activeWorkspaceId = ch.workspaceId;
            state.activeChannelId = ch.id;
            state.isolationMode = ch.isolationMode || 'worktree';
            state.activeScenarioId = ch.scenarioId ?? null;
            if (ch.roleId) state.selectedRoleId = ch.roleId;
            state.sessionModelOverride = null;
            state.directorMode = false;
            state.activeView = 'workspaces';
            state.mobileDrawerOpen = false;
            applySmartDiffCollapse(ch);
            renderAll();
          }
          break;
        }
        case 'toggle-pin': {
          const ch = state.channels.find((c) => c.id === el.dataset.channelId);
          if (ch) {
            ch.pinned = !ch.pinned;
            renderAll();
            showToast(ch.pinned ? `已置顶「${ch.title}」` : `已取消置顶「${ch.title}」`);
          }
          break;
        }
        case 'open-project-menu': {
          state.projectMenuWsId = el.dataset.wsId;
          WR.renderPopovers(state);
          break;
        }
        case 'open-settings': {
          hideOpenPopovers();
          state.activeView = 'settings';
          state.settingsSection = el.dataset.section || 'scenarios';
          state.mobileDrawerOpen = false;
          renderAll();
          break;
        }
        case 'exit-settings': {
          state.activeView = 'workspaces';
          state.mobileDrawerOpen = false;
          renderAll();
          break;
        }
        case 'switch-empty-mode': {
          const ch = WR.getChannel(state);
          const ws = WR.getWorkspace(state, ch.workspaceId);
          const isOffice = ws.kind === 'folder';
          if (ch && ch.messages.length === 0) {
            const targetMode = el.dataset.mode;
            ch.type = targetMode;
            if (targetMode === 'rfc') {
              ch.title = isOffice ? '新业务策略红蓝评审' : '新架构方案红蓝评审';
              ch.rfcRule = 'debate';
              ch.modeLabel = '红蓝对抗';
              ch.seats = isOffice
                ? [
                    { roleId: 'ag-pm', stance: '蓝军立项主笔' },
                    { roleId: 'ag-da', stance: '红军反方质询' },
                    { roleId: 'ag-sr', stance: '风险边界审计' }
                  ]
                : [
                    { roleId: 'ag-ar', stance: '蓝军立项主笔' },
                    { roleId: 'ag-be', stance: '红军反方质询' },
                    { roleId: 'ag-sr', stance: '风险边界审计' }
                  ];
            } else {
              ch.title = `新对话 · ${ws.name}`;
              ch.modeLabel = isOffice ? '文档' : '就绪';
              ch.seats = null;
            }
            state.diffPaneCollapsed = true;
            renderAll();
          }
          break;
        }
        case 'focus-subtask': {
          const ch = state.channels.find((c) => c.id === el.dataset.channelId);
          if (ch) {
            state.activeWorkspaceId = ch.workspaceId;
            state.activeChannelId = ch.id;
            state.activeView = 'workspaces';
            state.diffPaneCollapsed = false;
            state.activeDiffScope = `role:${el.dataset.roleCode}`;
            state.splitActivePane = 'diff';
            state.mobileDrawerOpen = false;
            renderAll();
            showToast(`右侧已切换至 ${el.dataset.roleCode} 独立产出`);
          }
          break;
        }
        case 'new-thread': {
          const ws = WR.getWorkspace(state, el.dataset.wsId);
          const id = 'ch-new-' + Date.now();
          const roleId = ws.kind === 'folder' ? 'ag-pm' : 'ag-mp';
          state.channels.unshift({
            id,
            workspaceId: ws.id,
            type: 'thread',
            title: `新对话 · ${ws.name}`,
            modeLabel: ws.kind === 'folder' ? '文档' : '就绪',
            roleId,
            isolationMode: ws.kind === 'folder' ? 'local' : 'worktree',
            scenarioId: ws.kind === 'folder' ? 'sc-office-q4' : 'sc-ui-sandbox',
            updatedAt: '刚刚',
            delegation: null,
            contextReceipt: {
              runId: 'run-ready',
              scenarioName: ws.kind === 'folder' ? 'Q4 商业化方案与文档协同' : '桌面视觉升级与沙箱审计',
              driver: ws.kind === 'folder' ? 'claude-code' : 'claude-code + codex',
              items: [
                { type: 'memory', id: 'mem-wcag', name: '场景约束记忆', sizeLabel: '2.4 KiB', target: '<sandbox>/scenario-prompt.md', status: 'mounted', evidence: '已挂载至沙箱，等待首轮执行读取' },
                { type: 'skill', id: 'sk-modern-web', name: 'modern-web-guidance', sizeLabel: 'SKILL.md', target: '<sandbox>/skills/modern-web-guidance', status: 'mounted', roleId: 'ag-fe', grantMode: 'ephemeral_session', evidence: '已挂载至沙箱，等待首轮触发' }
              ]
            },
            messages: []
          });
          hideOpenPopovers();
          state.activeWorkspaceId = ws.id;
          state.activeChannelId = id;
          state.selectedRoleId = roleId;
          state.isolationMode = ws.kind === 'folder' ? 'local' : 'worktree';
          state.activeScenarioId = ws.kind === 'folder' ? 'sc-office-q4' : 'sc-ui-sandbox';
          state.activeView = 'workspaces';
          state.splitActivePane = 'stream';
          state.diffPaneCollapsed = true;
          state.mobileDrawerOpen = false;
          renderAll();
          document.getElementById('composer-input')?.focus();
          break;
        }
        case 'new-rfc': {
          const ws = WR.getWorkspace(state, el.dataset.wsId);
          const id = 'ch-rfc-new-' + Date.now();
          const isOffice = ws.kind === 'folder';
          state.channels.unshift({
            id,
            workspaceId: ws.id,
            type: 'rfc',
            title: isOffice ? '新业务策略红蓝评审' : '新架构方案红蓝评审',
            rfcRule: 'debate',
            modeLabel: '红蓝对抗',
            scenarioId: isOffice ? 'sc-office-q4' : 'sc-ui-sandbox',
            updatedAt: '刚刚',
            consensusLocked: false,
            consensusCard: null,
            seats: isOffice
              ? [
                  { roleId: 'ag-pm', stance: '蓝军立项主笔' },
                  { roleId: 'ag-da', stance: '红军反方质询' },
                  { roleId: 'ag-sr', stance: '风险边界审计' }
                ]
              : [
                  { roleId: 'ag-ar', stance: '蓝军立项主笔' },
                  { roleId: 'ag-be', stance: '红军反方质询' },
                  { roleId: 'ag-sr', stance: '风险边界审计' }
                ],
            messages: []
          });
          hideOpenPopovers();
          state.activeWorkspaceId = ws.id;
          state.activeChannelId = id;
          state.activeView = 'workspaces';
          state.splitActivePane = 'stream';
          state.diffPaneCollapsed = true;
          state.mobileDrawerOpen = false;
          renderAll();
          showToast('已创建方案评审室（只读探查模式）');
          break;
        }
        case 'run-starter':
          startSimulatedTurn(el.dataset.prompt, []);
          break;
        case 'open-import-workspace':
          openImportWorkspaceDialog();
          break;
        case 'fill-import-path': {
          const inp = document.getElementById('input-import-path');
          const prev = document.getElementById('import-probe-preview');
          if (inp) inp.value = el.dataset.path;
          const isOff = el.dataset.path.includes('Documents');
          if (prev) {
            prev.textContent = isOff
              ? '探测预览：未检测到 .git -> 启用【本地文档目录原地读写】，自动隐藏 Git 术语并开启文档修订对比'
              : '探测预览：检测到 .git (main) · AGENTS.md · .worktreeinclude · 默认目录级智能沙箱';
          }
          break;
        }
        case 'go-view':
          state.activeView = el.dataset.view;
          state.mobileDrawerOpen = false;
          renderAll();
          break;
        case 'go-assets-tab':
          hideOpenPopovers();
          state.activeView = 'settings';
          state.settingsSection = el.dataset.tab === 'scenarios' ? 'scenarios' : 'assets';
          if (el.dataset.tab !== 'scenarios') state.activeAssetTab = el.dataset.tab;
          renderAll();
          break;
        case 'toggle-diff-pane':
          state.diffPaneCollapsed = !state.diffPaneCollapsed;
          renderAll();
          break;
        case 'set-rfc-rule': {
          const ch = WR.getChannel(state);
          ch.rfcRule = el.dataset.rule;
          const labels = { debate: '红蓝对抗', audit: '边界挑刺', roundtable: '自由研讨' };
          ch.modeLabel = labels[el.dataset.rule];
          renderAll();
          showToast(`评审室规则切换为：${labels[el.dataset.rule]}`);
          break;
        }
        case 'rfc-next-round': advanceRfcRound(); break;
        case 'rfc-synthesize': synthesizeRfcConsensus(); break;
        case 'rfc-handoff-planner': handoffRfcToPlanner(); break;
        case 'toggle-director-mode':
          state.directorMode = !state.directorMode;
          renderAll();
          document.getElementById('composer-input')?.focus();
          break;
        case 'set-isolation': {
          const ws = WR.getWorkspace(state, state.activeWorkspaceId);
          if (el.dataset.mode === 'worktree' && ws.kind === 'folder') {
            showToast('当前为普通办公文件夹，请先点击下方「开启并发隔离保护」');
            return;
          }
          state.isolationMode = el.dataset.mode;
          WR.getChannel(state).isolationMode = el.dataset.mode;
          hideOpenPopovers();
          renderAll();
          showToast(`已切换为：${el.dataset.mode === 'worktree' ? 'Worktree 隔离工作树' : 'Local 原地直改'}`);
          break;
        }
        case 'silent-git-init': {
          const ws = WR.getWorkspace(state, state.activeWorkspaceId);
          ws.kind = 'git';
          ws.branch = 'main';
          ws.worktreeActive = 'wt-docs-01';
          ws.worktreeCount = 1;
          state.isolationMode = 'worktree';
          WR.getChannel(state).isolationMode = 'worktree';
          hideOpenPopovers();
          renderAll();
          showToast(`已为 ${ws.name} 静默初始化隔离工作树与快照保护`);
          break;
        }
        case 'set-scenario': {
          state.activeScenarioId = el.dataset.scenarioId || null;
          const ch = WR.getChannel(state);
          ch.scenarioId = state.activeScenarioId;
          const sc = WR.getScenario(state, state.activeScenarioId);
          if (sc) {
            ch.contextReceipt = {
              runId: 'run-sc-' + String(Date.now()).slice(-4),
              scenarioName: sc.name,
              driver: WR.getRole(state, state.selectedRoleId).adapter,
              items: [
                ...sc.memoryBlockIds.map((id) => {
                  const m = state.memoryBlocks.find((x) => x.id === id);
                  return { type: 'memory', id, name: m ? m.title : id, sizeLabel: m ? `${(m.bytes / 1024).toFixed(1)} KiB` : 'Markdown', target: '<sandbox>/scenario-prompt.md', status: 'mounted', evidence: '已热挂载至沙箱，下轮执行时自动验证读取' };
                }),
                ...sc.mcpMounts.map((mc) => ({
                  type: 'mcp', id: mc.mcpId, name: mc.mcpId.replace(/^mcp-/, ''), sizeLabel: `${mc.enabledTools.length} tools`, target: '/api/v1/mcp/hub?tools=on-demand', status: 'mounted', evidence: `白名单已注入：${mc.enabledTools.join(', ')}`
                })),
                ...sc.roleSkillGrants.map((g) => {
                  const sk = state.skills.find((x) => x.id === g.skillId);
                  return { type: 'skill', id: g.skillId, name: sk ? sk.name : g.skillId, sizeLabel: 'SKILL.md', target: `<sandbox>/skills/${sk ? sk.name : g.skillId}`, status: 'mounted', roleId: g.roleId, grantMode: g.mode, evidence: '软链已挂载至沙箱，等待调用点亮 Verified' };
                })
              ]
            };
          }
          hideOpenPopovers();
          renderAll();
          showToast(sc ? `已热挂载业务场景：${sc.name}` : '已卸下业务场景');
          break;
        }
        case 'select-role': {
          state.selectedRoleId = el.dataset.roleId;
          state.sessionModelOverride = null;
          const r = WR.getRole(state, el.dataset.roleId);
          state.sessionEffortOverride = r.effort;
          hideOpenPopovers();
          renderAll();
          showToast(r.canDelegate
            ? `已切换为主控委派角色：${r.name}（自动按复杂度分级路由）`
            : `已切换为专项直连角色：${r.name}（跳过规划器零开销执行）`);
          break;
        }
        case 'set-effort':
          state.sessionEffortOverride = el.dataset.effort;
          renderAll();
          break;
        case 'promote-skill': {
          const role = WR.getRole(state, el.dataset.roleId);
          const skId = el.dataset.skillId;
          if (role && !role.boundSkills.includes(skId)) role.boundSkills.push(skId);
          state.scenarios.forEach((sc) => {
            sc.roleSkillGrants.forEach((g) => {
              if (g.roleId === el.dataset.roleId && g.skillId === skId) g.mode = 'promote_persistent';
            });
          });
          const ch = WR.getChannel(state);
          if (ch.contextReceipt) {
            ch.contextReceipt.items.forEach((it) => {
              if (it.id === skId && it.roleId === el.dataset.roleId) it.grantMode = 'promote_persistent';
            });
          }
          renderAll();
          showToast(`已将临时技能固化为 ${role.name} 的永久技能`);
          break;
        }
        case 'resolve-permission': {
          const permId = el.dataset.permId;
          const dec = el.dataset.decision;
          state.permissionDecisions[permId] = dec;
          const ch = WR.getChannel(state);
          if (ch.delegation) {
            const t2 = ch.delegation.subtasks.find((t) => t.id === 'T-02');
            const t3 = ch.delegation.subtasks.find((t) => t.id === 'T-03');
            if (t2 && dec !== 'deny') {
              t2.status = 'done';
              t2.stageText = '已完成';
              if (t3) { t3.status = 'running'; t3.stageText = '越界与锁审计中'; }
            }
          }
          renderAll();
          showToast(dec === 'deny' ? '已拒绝越界写入，保持沙箱隔离' : '已放行权限，子任务已继续推进');
          break;
        }
        case 'toggle-subtask-pause': {
          const ch = WR.getChannel(state);
          const sub = ch.delegation?.subtasks.find((s) => s.id === el.dataset.subtaskId);
          if (sub) {
            sub.status = sub.status === 'paused' ? 'running' : 'paused';
            renderAll();
            showToast(`子任务 ${sub.id} 已${sub.status === 'paused' ? '暂停（兄弟节点不受影响）' : '恢复运行'}`);
          }
          break;
        }
        case 'focus-diff-file': {
          state.focusedDiffFile = el.dataset.filePath;
          state.diffPaneCollapsed = false;
          state.splitActivePane = 'diff';
          const ws = WR.getWorkspace(state, state.activeWorkspaceId);
          const fileObj = state.diffs[ws.id]?.[el.dataset.filePath];
          if (fileObj && !fileObj.scopes.includes(state.activeDiffScope)) {
            state.activeDiffScope = 'all_plan';
          }
          renderAll();
          const card = document.querySelector(`[data-diff-card="${CSS.escape(el.dataset.filePath)}"]`);
          card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          break;
        }
        case 'set-diff-scope': state.activeDiffScope = el.dataset.scope; renderAll(); break;
        case 'set-diff-mode': state.diffViewMode = el.dataset.mode; renderAll(); break;
        case 'keep-file':
          state.diffFileDecisions[el.dataset.filePath] = 'kept';
          renderAll();
          showToast(`已非阻塞保留 ${splitPath(el.dataset.filePath).base}`);
          break;
        case 'revert-file':
          state.diffFileDecisions[el.dataset.filePath] = 'reverted';
          renderAll();
          showToast(`已还原 ${splitPath(el.dataset.filePath).base}`);
          break;
        case 'reset-file-decision':
          delete state.diffFileDecisions[el.dataset.filePath];
          renderAll();
          break;
        case 'keep-hunk':
          state.diffHunkDecisions[el.dataset.hunkId] = 'kept';
          renderAll();
          showToast('已非阻塞保留该修订块');
          break;
        case 'revert-hunk':
          state.diffHunkDecisions[el.dataset.hunkId] = 'reverted';
          renderAll();
          showToast('已还原该修订块');
          break;
        case 'open-line-comment':
          state.inlineCommentDraft = { filePath: el.dataset.filePath, lineNo: Number(el.dataset.lineNo) };
          renderAll();
          document.getElementById('inline-comment-input')?.focus();
          break;
        case 'cancel-line-comment':
          state.inlineCommentDraft = null;
          renderAll();
          break;
        case 'remove-anchor':
          state.composerAnchors = state.composerAnchors.filter((a) => a.id !== el.dataset.anchorId);
          renderAll();
          break;
        case 'open-external-editor':
          hideOpenPopovers();
          showToast(`已唤起本地 ${el.dataset.editor}`);
          break;
        case 'apply-to-main': {
          const ws = WR.getWorkspace(state, state.activeWorkspaceId);
          state.planMerged = true;
          if (ws.worktreeCount > 1) ws.worktreeCount -= 1;
          renderAll();
          showToast(ws.kind === 'git'
            ? '已通过双重路径校验并合入 main 分支，工作树快照已自动归档'
            : '已确认并归档本地文档全部修订');
          break;
        }
        case 'send-message': {
          const inp = document.getElementById('composer-input');
          const txt = (inp?.value || state.composerText || '').trim();
          if (!txt && state.composerAnchors.length === 0) {
            showToast('请输入指令或先添加右侧行级批注');
            return;
          }
          const fullPrompt = txt || state.composerAnchors.map((a) => `[${splitPath(a.filePath).base}:L${a.lineNo}] ${a.comment}`).join('；');
          startSimulatedTurn(fullPrompt, state.composerAnchors);
          break;
        }
        case 'steer-run': {
          const inp = document.getElementById('composer-input');
          const txt = (inp?.value || '').trim() || '优先保证 Windows 路径分隔符兼容，跳过无关格式化';
          const ch = WR.getChannel(state);
          const last = ch.messages[ch.messages.length - 1];
          if (last && last.workTrace) {
            last.workTrace.steps.push({ kind: 'steer', text: `盘中纠偏注入：${txt}` });
            last.workTrace.liveLine = `纠偏已生效：${txt}`;
          }
          state.composerText = '';
          renderAll();
          showToast('盘中纠偏指令已实时注入当前运行回合');
          break;
        }
        case 'queue-run': {
          const inp = document.getElementById('composer-input');
          const txt = (inp?.value || '').trim();
          if (!txt) { showToast('请先输入待排队的后续指令'); return; }
          state.queuedMessages.push(txt);
          state.composerText = '';
          renderAll();
          showToast('已加入队列，当前回合完成后自动执行');
          break;
        }
        case 'stop-run': {
          clearTimeout(activeRunTimer);
          state.isRunning = false;
          const ch = WR.getChannel(state);
          const last = ch.messages[ch.messages.length - 1];
          if (last) {
            last.streamingSkeleton = false;
            last.text = last.text || '运行已手动中止，工作区快照与会话上下文已完整保留。';
            if (last.workTrace) {
              last.workTrace.status = 'done';
              last.workTrace.summary = '已手动中止';
            }
          }
          renderAll();
          showToast('已中止运行并安全回收子进程树');
          break;
        }

        /* Dimension 2: Sessions */
        case 'select-native-session':
          state.selectedNativeSessionId = el.dataset.sessionId;
          state.selectedNativeBranch = 'main';
          renderAll();
          break;
        case 'select-native-branch':
          state.selectedNativeBranch = el.dataset.branch;
          renderAll();
          break;
        case 'reindex-sessions':
          showToast('已完成 6 类本地工具只读增量扫描（外部文件零写入）');
          break;
        case 'native-safe-fork': {
          const s = state.nativeSessions.find((x) => x.id === el.dataset.sessionId);
          if (!s || !s.supportsNativeResume) return;
          const newId = 'ch-fork-' + Date.now();
          const isOffice = s.cwd.includes('Documents');
          const targetWsId = isOffice ? 'ws-q4-strategy' : 'ws-agent-delegate';
          state.channels.unshift({
            id: newId,
            workspaceId: targetWsId,
            type: 'thread',
            title: `分叉续接：${s.title.slice(0, 22)}`,
            modeLabel: '安全分叉',
            roleId: 'ag-be',
            isolationMode: isOffice ? 'local' : 'worktree',
            scenarioId: state.activeScenarioId,
            updatedAt: '刚刚',
            delegation: null,
            contextReceipt: null,
            messages: [{
              id: 'm-fork-' + Date.now(),
              sender: 'agent',
              roleId: 'ag-be',
              model: 'gpt-5.3-codex',
              adapter: ['codex', 'claude-code', 'opencode', 'pi'].includes(s.source) ? s.source : 'codex',
              timestamp: new Date().toTimeString().slice(0, 5),
              workTrace: {
                collapsed: true,
                status: 'done',
                summary: '原生安全分叉已就绪 · 已自动迁移会话目录',
                steps: [{ kind: 'fork', text: s.resumeCmd }]
              },
              text: `已通过原生 CLI 安全分叉接管会话 \`${s.nativeSessionId}\`（分支 \`${state.selectedNativeBranch}\`），原终端历史记录零污染。请直接输入下一步指令。`
            }]
          });
          state.activeWorkspaceId = targetWsId;
          state.activeChannelId = newId;
          state.activeView = 'workspaces';
          state.splitActivePane = 'stream';
          renderAll();
          showToast('已通过原生 CLI 安全分叉并开启独立会话');
          break;
        }
        case 'open-briefing-handoff':
          openBriefingHandoffDialog(el.dataset.sessionId);
          break;

        /* Dimension 3: Assets */
        case 'set-asset-tab': state.activeAssetTab = el.dataset.tab; renderAll(); break;
        case 'select-scenario-edit': state.selectedScenarioId = el.dataset.scenarioId; renderAll(); break;
        case 'activate-scenario-now': {
          state.activeScenarioId = el.dataset.scenarioId;
          WR.getChannel(state).scenarioId = el.dataset.scenarioId;
          state.activeView = 'workspaces';
          renderAll();
          const sc = WR.getScenario(state, el.dataset.scenarioId);
          showToast(`已在当前工作区激活业务场景：${sc.name}`);
          break;
        }
        case 'open-new-scenario': openGenericDialog('new-scenario'); break;
        case 'confirm-new-scenario': {
          const name = (document.getElementById('sc-name')?.value || '').trim();
          if (!name) { showToast('请输入场景名称'); return; }
          const scId = 'sc-' + Date.now();
          state.scenarios.push({
            id: scId,
            name,
            badge: (document.getElementById('sc-badge')?.value || '自定义场景').trim(),
            description: (document.getElementById('sc-desc')?.value || '按需热挂载的自定义业务场景。').trim(),
            workspaceId: state.activeWorkspaceId,
            memoryBlockIds: ['mem-wcag'],
            mcpMounts: [],
            roleSkillGrants: []
          });
          state.selectedScenarioId = scId;
          closeTopLayerDialog(document.getElementById('dlg-generic'));
          renderAll();
          showToast(`已创建业务场景：${name}`);
          break;
        }
        case 'scan-local-skills':
          showToast('已扫描本机 ~/.claude/skills、~/.agents/skills 与 ~/.gemini/config/skills');
          break;
        case 'toggle-mcp-hub':
          state.mcpHubEnabled = !state.mcpHubEnabled;
          renderAll();
          showToast(state.mcpHubEnabled ? 'Delegate MCP Hub 单例进程池已启用' : '已切换为各工具独立拉起模式');
          break;
        case 'select-mcp': state.selectedMcpId = el.dataset.mcpId; renderAll(); break;
        case 'set-mcp-dialect': state.mcpDialectTab = el.dataset.dialect; renderAll(); break;
        case 'absorb-memory': {
          const m = state.memoryBlocks.find((x) => x.id === el.dataset.memoryId);
          if (m) {
            m.content += '\n- Windows 宿主解除 NTFS Junction 优先使用 fs.unlink';
            m.syncStatus = 'clean';
            m.bytes += 64;
            m.lines += 1;
            renderAll();
            showToast(`已将外部编辑反向吸纳回中央库 (${m.title})`);
          }
          break;
        }
        case 'open-conflict-merge': openGenericDialog('conflict-merge', el.dataset.memoryId); break;
        case 'resolve-conflict': {
          const m = state.memoryBlocks.find((x) => x.id === el.dataset.memoryId);
          if (m) {
            if (el.dataset.pick === 'merge') {
              m.content += '\n- 支持企业自建内网镜像仓库分发技能包';
              m.bytes += 54;
              m.lines += 1;
            }
            m.syncStatus = 'clean';
          }
          closeTopLayerDialog(document.getElementById('dlg-generic'));
          renderAll();
          showToast('冲突已解决并通过受管边界标记同步落盘');
          break;
        }
        case 'restore-backup':
          hideOpenPopovers();
          showToast(`已从快照 ${el.dataset.backupId} 恢复外部配置文件`);
          break;
        case 'restore-wt-snap':
          closeTopLayerDialog(document.getElementById('dlg-worktrees'));
          showToast(`已从归档快照 ${el.dataset.snapName} 完整还原隔离工作树`);
          break;

        /* Dimension 4: Roster */
        case 'doctor-refresh':
          showToast('本地 CLI 探测已刷新：4 个双向执行驱动与 2 个只读索引工具均就绪');
          break;
        case 'select-roster': state.selectedRosterId = el.dataset.roleId; renderAll(); break;
        case 'open-new-roster': openGenericDialog('new-roster'); break;
        case 'confirm-new-roster': {
          const name = (document.getElementById('ag-name')?.value || '').trim();
          if (!name) { showToast('请输入角色名称'); return; }
          const mono = ((document.getElementById('ag-mono')?.value || 'AG').trim().toUpperCase()).slice(0, 2);
          const adapter = document.getElementById('ag-adapter')?.value || 'claude-code';
          const rt = state.cliRuntimes.find((x) => x.id === adapter) || state.cliRuntimes[0];
          const canDel = document.getElementById('ag-delegate')?.value === '1';
          const id = 'ag-' + Date.now();
          state.roster.push({
            id,
            monogram: mono,
            name,
            title: canDel ? '自定义主控委派角色' : '自定义专项直连角色',
            domain: 'engineering',
            canDelegate: canDel,
            adapter,
            model: rt.models[0],
            effort: 'high',
            trustMode: 'sandbox_smart',
            status: 'online',
            boundSkills: ['sk-code-review'],
            boundMcps: [],
            memo: (document.getElementById('ag-memo')?.value || '遵循仓库规范与沙箱边界。').trim()
          });
          state.selectedRosterId = id;
          closeTopLayerDialog(document.getElementById('dlg-generic'));
          renderAll();
          showToast(`已创建角色 ${mono} · ${name}`);
          break;
        }
      }
    });

    /* Change & Input Delegation */
    document.addEventListener('change', (e) => {
      const el = e.target.closest('[data-action]');
      if (!el) return;
      const action = el.dataset.action;

      if (action === 'select-diff-scope') {
        state.activeDiffScope = el.value;
        renderAll();
      } else if (action === 'select-session-source') {
        state.nativeSessionFilterSource = el.value;
        renderAll();
      } else if (action === 'select-session-reason') {
        state.nativeSessionFilterEndReason = el.value;
        renderAll();
      } else if (action === 'override-model') {
        state.sessionModelOverride = el.value;
        renderAll();
        showToast(`本会话模型已覆盖为 ${el.value}`);
      } else if (action === 'toggle-scenario-memory') {
        const sc = state.scenarios.find((s) => s.id === el.dataset.scenarioId);
        const memId = el.dataset.memoryId;
        if (sc) {
          if (el.checked && !sc.memoryBlockIds.includes(memId)) sc.memoryBlockIds.push(memId);
          else if (!el.checked) sc.memoryBlockIds = sc.memoryBlockIds.filter((x) => x !== memId);
          renderAll();
        }
      } else if (action === 'toggle-scenario-mcp') {
        const sc = state.scenarios.find((s) => s.id === el.dataset.scenarioId);
        const mcpId = el.dataset.mcpId;
        if (sc) {
          if (el.checked) sc.mcpMounts.push({ mcpId, enabledTools: ['default_readonly'] });
          else sc.mcpMounts = sc.mcpMounts.filter((m) => m.mcpId !== mcpId);
          renderAll();
        }
      } else if (action === 'toggle-skill-target') {
        const sk = state.skills.find((x) => x.id === el.dataset.skillId);
        if (sk) {
          sk.targets[el.dataset.agent] = el.checked;
          showToast(`${sk.name} → ${el.dataset.agent} 已${el.checked ? '建立软链' : '解除受管同步'}`);
        }
      } else if (action === 'toggle-default-receive') {
        state.agentDefaultAutoReceive[el.dataset.agent] = el.checked;
        showToast(`${el.dataset.agent} 默认接收新资产开关已${el.checked ? '开启' : '关闭'}`);
      } else if (action === 'toggle-roster-delegate') {
        const r = WR.getRole(state, el.dataset.roleId);
        r.canDelegate = el.checked;
        renderAll();
        showToast(`${r.name} 已切换为 ${r.canDelegate ? '主控委派角色' : '专项直连角色'}`);
      } else if (action === 'update-roster-field') {
        const r = WR.getRole(state, el.dataset.roleId);
        r[el.dataset.field] = el.value;
        if (el.dataset.field === 'adapter') {
          const rt = state.cliRuntimes.find((x) => x.id === el.value);
          if (rt && rt.models.length) r.model = rt.models[0];
        }
        renderAll();
      }
    });

    document.addEventListener('input', (e) => {
      if (e.target.id === 'composer-input') {
        state.composerText = e.target.value;
      } else if (e.target.id === 'input-fts-search') {
        state.nativeSessionSearch = e.target.value;
        const pos = e.target.selectionStart;
        VR.renderSessionsView(state);
        const nextInp = document.getElementById('input-fts-search');
        if (nextInp) {
          nextInp.focus();
          nextInp.setSelectionRange(pos, pos);
        }
      } else if (e.target.dataset.action === 'update-roster-memo') {
        const r = WR.getRole(state, e.target.dataset.roleId);
        if (r) r.memo = e.target.value;
      }
    });

    document.addEventListener('submit', (e) => {
      const form = e.target.closest('[data-action="submit-line-comment"]');
      if (!form) return;
      e.preventDefault();
      const text = (document.getElementById('inline-comment-input')?.value || '').trim();
      if (!text || !state.inlineCommentDraft) return;
      state.composerAnchors.push({
        id: 'anc-' + Date.now(),
        filePath: state.inlineCommentDraft.filePath,
        lineNo: state.inlineCommentDraft.lineNo,
        comment: text
      });
      state.inlineCommentDraft = null;
      state.splitActivePane = 'stream';
      renderAll();
      document.getElementById('composer-input')?.focus();
      showToast('已将行批注锚点填入底部返工输入框');
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
        const hadPopover = Boolean(document.querySelector('[popover]:popover-open'));
        hideOpenPopovers();
        if (state.mobileDrawerOpen) {
          state.mobileDrawerOpen = false;
          syncDrawerClasses();
          return;
        }
        if (!hadPopover && state.activeView === 'settings') {
          state.activeView = 'workspaces';
          renderAll();
        }
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openCommandPalette();
      } else if (mod && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        if (window.innerWidth <= 1023) state.mobileDrawerOpen = !state.mobileDrawerOpen;
        else state.sidebarCollapsed = !state.sidebarCollapsed;
        renderAll();
      } else if (mod && e.key === '\\') {
        e.preventDefault();
        state.diffPaneCollapsed = !state.diffPaneCollapsed;
        renderAll();
      } else if (mod && ['1', '2', '3', '4'].includes(e.key)) {
        e.preventDefault();
        if (e.key === '1') state.activeView = 'workspaces';
        else if (e.key === '2') state.activeView = 'sessions';
        else if (e.key === '3') { state.activeView = 'settings'; state.settingsSection = 'scenarios'; }
        else if (e.key === '4') { state.activeView = 'settings'; state.settingsSection = 'roster'; }
        renderAll();
      } else if (mod && e.key === 'Enter' && document.activeElement?.id === 'composer-input') {
        e.preventDefault();
        document.querySelector('[data-action="send-message"]')?.click();
      }
    });

    /* Resizable Right Pane Splitter */
    const resizer = document.getElementById('pane-resizer');
    let dragging = false;
    resizer.addEventListener('pointerdown', (e) => {
      dragging = true;
      resizer.classList.add('is-dragging');
      resizer.setPointerCapture(e.pointerId);
    });
    resizer.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const nextW = Math.max(340, Math.min(680, window.innerWidth - e.clientX));
      state.diffPaneWidth = nextW;
      document.getElementById('diff-pane').style.width = `${nextW}px`;
    });
    resizer.addEventListener('pointerup', () => {
      dragging = false;
      resizer.classList.remove('is-dragging');
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    renderStaticIcons();
    wireDialogFallbacks();
    wirePopoverAnchorFallback();
    bindEvents();
    renderAll();
  });
})(window);
