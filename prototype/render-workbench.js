/* Agent-Delegate v4 — Dimension 1 Studio Renderer: Quiet High-Density Stream, Active Scenario×Receipt Rail, De-Git Office Mode, 2-Row Diff Pane */
(function (global) {
  'use strict';

  const { icon, monogram } = global.Icons;

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatInlineMd(text) {
    let html = esc(text);
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return html;
  }

  function splitPath(fullPath) {
    const clean = String(fullPath || '').replace(/\\/g, '/');
    const idx = clean.lastIndexOf('/');
    if (idx === -1) return { base: clean, dir: '' };
    return { base: clean.slice(idx + 1), dir: clean.slice(0, idx) };
  }

  function getRole(state, roleId) {
    return state.roster.find((r) => r.id === roleId) || state.roster[0];
  }

  function getWorkspace(state, wsId) {
    return state.workspaces.find((w) => w.id === wsId) || state.workspaces[0];
  }

  function getChannel(state) {
    return state.channels.find((c) => c.id === state.activeChannelId) || state.channels[0];
  }

  function getScenario(state, scId) {
    if (!scId) return null;
    return state.scenarios.find((s) => s.id === scId) || null;
  }

  /* Workspace-Aware Vocabulary (De-Git-ify automatically for non-Git office folders) */
  function getVocab(ws) {
    const isOffice = ws.kind === 'folder';
    return {
      isOffice,
      threadsHeading: isOffice ? '协同对话' : '开发对话',
      reviewRoomHeading: '方案评审室',
      paneTitle: isOffice ? '文档修订对比' : '代码 Diff 审阅',
      splitTabLabel: isOffice ? '修订' : '审阅',
      scopeLastTurn: isOffice ? '本轮修订' : 'Last Turn',
      scopeRolePrefix: isOffice ? '协作者: ' : 'Role: ',
      scopeAllPlan: isOffice ? '全部修订' : 'All Plan',
      scopeWorkingTree: isOffice ? '当前草稿' : 'Working Tree',
      viewUnified: isOffice ? '行内修订' : 'Unified',
      viewSplit: isOffice ? '双栏对照' : 'Split',
      keepLabel: isOffice ? '保留' : 'Keep',
      revertLabel: isOffice ? '还原' : 'Revert',
      applyCta: isOffice ? '确认全部修订' : 'Apply to main',
      applyDone: isOffice ? '已归档修订' : '已合入 main',
      envMeta: isOffice ? '本地文档目录 · 原地读写' : `${ws.branch}${ws.worktreeActive ? ' · ' + ws.worktreeActive : ''}`
    };
  }

  function statusDotClass(status) {
    if (status === 'done' || status === 'completed' || status === 'clean' || status === 'verified_used' || status === 'online') return 'status-dot--ok';
    if (status === 'running') return 'status-dot--run status-dot--pulse';
    if (status === 'queued' || status === 'mounted' || status === 'interrupted' || status === 'external_modified' || status === 'abandoned') return 'status-dot--warn';
    if (status === 'error_cascade' || status === 'conflict' || status === 'denied') return 'status-dot--err';
    return 'status-dot--muted';
  }

  function renderTopbar(state) {
    const ws = getWorkspace(state, state.activeWorkspaceId);
    const ch = getChannel(state);
    const vocab = getVocab(ws);
    const crumbEl = document.getElementById('topbar-breadcrumb');
    const wtBtn = document.getElementById('btn-worktree-gc');
    const wtLabel = document.getElementById('top-wt-label');
    const splitSwitch = document.getElementById('split-pane-switch');
    const splitDiffLbl = document.getElementById('split-diff-tab-label');

    const settingsLabels = {
      scenarios: '业务场景',
      assets: '资产同步中心',
      roster: '角色工坊',
      engines: '本地引擎体检'
    };

    if (state.activeView === 'workspaces') {
      crumbEl.innerHTML = `
        <strong>${esc(ws.name)}</strong>
        <span class="muted">/</span>
        <span>${esc(ch.title)}</span>
        <span class="meta-dot muted mono" style="font-size:13px;">${esc(vocab.envMeta)}</span>
      `;
      if (splitSwitch) splitSwitch.hidden = false;
      if (splitDiffLbl) splitDiffLbl.textContent = vocab.splitTabLabel;
    } else if (state.activeView === 'sessions') {
      crumbEl.innerHTML = `<strong>外部会话库</strong><span class="meta-dot muted" style="font-size:13px;">6 类本地工具只读索引</span>`;
      if (splitSwitch) splitSwitch.hidden = true;
    } else {
      crumbEl.innerHTML = `<strong>设置</strong><span class="muted">/</span><span>${esc(settingsLabels[state.settingsSection] || '配置')}</span>`;
      if (splitSwitch) splitSwitch.hidden = true;
    }

    /* Hide Worktree button in non-Git office workspaces or Settings */
    if (wtBtn) {
      wtBtn.style.display = (state.activeView === 'workspaces' && vocab.isOffice) || state.activeView === 'settings'
        ? 'none'
        : 'inline-flex';
    }
    const totalWt = state.workspaces.reduce((acc, w) => acc + (w.worktreeCount || 0), 0);
    wtLabel.textContent = `${totalWt}/15 WT`;

    /* Sync half-screen split tab pressed state */
    document.body.setAttribute('data-split-pane', state.splitActivePane);
    document.querySelectorAll('[data-action="set-split-pane"]').forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.pane === state.splitActivePane ? 'true' : 'false');
    });
  }

  function renderSidebar(state) {
    const topEl = document.getElementById('sidebar-top');
    const container = document.getElementById('sidebar-content');
    const footer = document.getElementById('sidebar-footer');

    /* Full-Stage Settings Mode Sidebar */
    if (state.activeView === 'settings') {
      topEl.innerHTML = `
        <button type="button" class="sidebar-back-btn" data-action="exit-settings">
          <span class="sidebar-action-left">
            ${icon('arrowLeft')}
            <span>返回工作区</span>
          </span>
          <kbd class="kbd">Esc</kbd>
        </button>
      `;

      const groups = [
        {
          title: '工作流与上下文',
          items: [
            { id: 'scenarios', label: '业务场景', iconName: 'scenario' },
            { id: 'assets', label: '资产同步中心', iconName: 'assets' }
          ]
        },
        {
          title: '智能体与运行环境',
          items: [
            { id: 'roster', label: '角色工坊', iconName: 'roster' },
            { id: 'engines', label: '本地引擎体检', iconName: 'terminal' }
          ]
        }
      ];

      container.innerHTML = groups.map((g) => `
        <div class="settings-nav-group">
          <div class="settings-nav-title">${g.title}</div>
          ${g.items.map((it) => `
            <button type="button" class="settings-nav-item ${state.settingsSection === it.id ? 'is-active' : ''}" data-action="open-settings" data-section="${it.id}">
              ${icon(it.iconName)}
              <span>${it.label}</span>
            </button>
          `).join('')}
        </div>
      `).join('');

      footer.innerHTML = `
        <span class="muted" style="font-size:13px;">本地运行 · 零云端上传</span>
        <span class="muted mono" style="font-size:13px;">v4</span>
      `;
      return;
    }

    /* Codex-Calm Primary Workspace Sidebar */
    topEl.innerHTML = `
      <button type="button" class="sidebar-action-btn" data-action="new-thread" data-ws-id="${esc(state.activeWorkspaceId)}">
        <span class="sidebar-action-left">
          ${icon('editSquare')}
          <span>新建对话</span>
        </span>
      </button>
      <button type="button" class="sidebar-action-btn ${state.activeView === 'sessions' ? 'is-active' : ''}" data-action="go-view" data-view="sessions">
        <span class="sidebar-action-left">
          ${icon('sessions')}
          <span>外部会话库</span>
        </span>
        <span class="muted mono" style="font-size:13px;">${state.nativeSessions.length}</span>
      </button>
    `;

    let html = '';

    /* Optional Pinned Threads Section (Codex Style) */
    const pinnedChannels = state.channels.filter((c) => c.pinned);
    if (pinnedChannels.length > 0) {
      html += '<div class="sidebar-section-head"><span>置顶</span></div>';
      html += '<div class="ws-block">';
      for (const ch of pinnedChannels) {
        const active = state.activeView === 'workspaces' && state.activeChannelId === ch.id;
        const hasRunning = ch.delegation && ch.delegation.subtasks.some((t) => t.status === 'running');
        html += `
          <div class="thread-row thread-row--pinned ${active ? 'is-active' : ''}">
            <button type="button" class="thread-item" data-action="select-channel" data-channel-id="${esc(ch.id)}" title="${esc(ch.title)}">
              <span class="thread-item-left">
                ${ch.type === 'rfc'
                  ? icon('rfc')
                  : hasRunning
                    ? '<span class="status-dot status-dot--run status-dot--pulse" aria-hidden="true"></span>'
                    : ''}
                <span class="thread-title">${esc(ch.title)}</span>
              </span>
            </button>
            <button type="button" class="thread-pin-btn is-pinned" data-action="toggle-pin" data-channel-id="${esc(ch.id)}" title="取消置顶" aria-label="取消置顶">
              ${icon('pin')}
            </button>
          </div>
        `;
      }
      html += '</div>';
    }

    html += `
      <div class="sidebar-section-head">
        <span>项目工作空间</span>
        <button type="button" class="btn btn--ghost btn--sm" style="height:24px;padding:0 6px;font-size:13px;" data-action="open-import-workspace" title="零配置导入本地项目或办公目录">
          ${icon('plus')} 导入
        </button>
      </div>
    `;

    for (const ws of state.workspaces) {
      const wsChannels = state.channels.filter((c) => c.workspaceId === ws.id);
      const isWsActive = state.activeWorkspaceId === ws.id;

      html += `
        <div class="ws-block">
          <div class="ws-header-row">
            <button type="button" class="ws-header" data-action="select-workspace" data-ws-id="${esc(ws.id)}" title="${esc(ws.path)}">
              <span class="ws-header-main">
                ${ws.kind === 'git' ? icon('folderGit') : icon('folder')}
                <span class="ws-name">${esc(ws.name)}</span>
              </span>
            </button>
            <div class="ws-hover-actions">
              <button type="button" class="ws-mini-btn" data-action="new-thread" data-ws-id="${esc(ws.id)}" title="在此工作空间新建对话" aria-label="新建对话">
                ${icon('plus')}
              </button>
              <button type="button" class="ws-mini-btn" popovertarget="pop-project-menu" data-action="open-project-menu" data-ws-id="${esc(ws.id)}" title="更多操作（含红蓝评审室）" aria-label="更多工作空间操作">
                ${icon('more')}
              </button>
            </div>
          </div>
      `;

      for (const ch of wsChannels) {
        const active = state.activeView === 'workspaces' && state.activeChannelId === ch.id;
        const hasRunning = ch.delegation && ch.delegation.subtasks.some((t) => t.status === 'running');
        html += `
          <div class="thread-row ${active ? 'is-active' : ''}">
            <button type="button" class="thread-item" data-action="select-channel" data-channel-id="${esc(ch.id)}" title="${esc(ch.title)}">
              <span class="thread-item-left">
                ${ch.type === 'rfc'
                  ? icon('rfc')
                  : hasRunning
                    ? '<span class="status-dot status-dot--run status-dot--pulse" aria-hidden="true"></span>'
                    : ''}
                <span class="thread-title">${esc(ch.title)}</span>
              </span>
            </button>
            <button type="button" class="thread-pin-btn ${ch.pinned ? 'is-pinned' : ''}" data-action="toggle-pin" data-channel-id="${esc(ch.id)}" title="${ch.pinned ? '取消置顶' : '置顶对话'}" aria-label="${ch.pinned ? '取消置顶' : '置顶对话'}">
              ${icon('pin')}
            </button>
          </div>
        `;

        if (ch.delegation && ch.delegation.subtasks.length > 0 && (active || isWsActive)) {
          html += '<div class="subagent-tree" aria-label="委派子角色状态">';
          for (const sub of ch.delegation.subtasks) {
            const r = getRole(state, sub.roleId);
            const scopeKey = `role:${r.monogram}`;
            const focused = active && state.activeDiffScope === scopeKey;
            const statusText = sub.status === 'done' ? '完成' : sub.status === 'running' ? '运行中' : sub.status === 'paused' ? '暂停' : '排队';
            html += `
              <button type="button" class="subagent-node ${focused ? 'is-focused' : ''}" data-action="focus-subtask" data-channel-id="${esc(ch.id)}" data-role-code="${esc(r.monogram)}">
                <span class="subagent-node-left">
                  ${monogram(r.monogram, false, 'sm')}
                  <span class="thread-title">${esc(r.name)}</span>
                </span>
                <span class="subagent-status">
                  <span class="status-dot ${statusDotClass(sub.status)}"></span>
                  <span>${statusText}</span>
                </span>
              </button>
            `;
          }
          html += '</div>';
        }
      }

      html += '</div>';
    }

    container.innerHTML = html;

    const runningCount = state.channels.reduce((acc, c) => {
      if (!c.delegation) return acc;
      return acc + c.delegation.subtasks.filter((s) => s.status === 'running').length;
    }, 0) + (state.isRunning ? 1 : 0);

    const readyCount = state.cliRuntimes.filter((r) => r.authenticated).length;

    /* Ultra-Quiet 1-Row Sidebar Footer (Settings + Minimal Health Trigger) */
    footer.innerHTML = `
      <button type="button" class="sidebar-settings-trigger" data-action="open-settings" data-section="scenarios">
        ${icon('settings')}
        <span>设置</span>
      </button>
      <button type="button" class="sidebar-health-trigger" data-action="open-settings" data-section="engines" title="查看本地 CLI 引擎与模型体检">
        <span class="status-dot ${runningCount > 0 ? 'status-dot--run status-dot--pulse' : 'status-dot--ok'}"></span>
        <span>${runningCount > 0 ? `${runningCount} 运行中` : `${readyCount} 引擎就绪`}</span>
      </button>
    `;
  }

  function renderCenterHeader(state) {
    const ch = getChannel(state);
    const ws = getWorkspace(state, ch.workspaceId);
    const vocab = getVocab(ws);
    const el = document.getElementById('center-header');

    let rightActions = '';
    if (ch.type === 'rfc') {
      const rules = [
        { id: 'debate', label: '红蓝对抗' },
        { id: 'audit', label: '边界挑刺' },
        { id: 'roundtable', label: '自由研讨' }
      ];
      rightActions = `
        <div class="segmented" role="group" aria-label="评审室议事规则">
          ${rules.map((r) => `
            <button type="button" class="segmented-btn" data-action="set-rfc-rule" data-rule="${r.id}" aria-pressed="${ch.rfcRule === r.id ? 'true' : 'false'}">${r.label}</button>
          `).join('')}
        </div>
        <button type="button" class="btn btn--sm hide-split" data-action="toggle-diff-pane">
          ${icon('panelRight')} ${state.diffPaneCollapsed ? `展开${vocab.splitTabLabel}` : '专注讨论'}
        </button>
      `;
    } else {
      const modeText = vocab.isOffice
        ? '原地安全修订'
        : (ch.isolationMode === 'worktree' ? 'Worktree 隔离' : 'Local 直改');
      rightActions = `
        <span class="meta-line mono" style="font-size:13px;">${esc(modeText)}</span>
        ${state.diffPaneCollapsed ? `
          <button type="button" class="btn btn--sm hide-split" data-action="toggle-diff-pane">
            ${icon('panelRight')} 展开${vocab.splitTabLabel}
          </button>
        ` : ''}
      `;
    }

    el.innerHTML = `
      <div class="center-header-title">
        ${ch.type === 'rfc' ? icon('rfc') : icon('thread')}
        <h1>${esc(ch.title)}</h1>
      </div>
      <div class="center-header-actions">${rightActions}</div>
    `;
  }

  function renderWorkTrace(trace, msgId) {
    if (!trace) return '';
    const isRunning = trace.status === 'running';
    const openAttr = isRunning ? 'open' : (trace.collapsed === false ? 'open' : '');
    const summaryContent = isRunning
      ? `<span class="status-dot status-dot--run status-dot--pulse"></span><span class="work-trace-live">${esc(trace.liveLine || trace.summary)}</span><span class="accent-text" style="font-size:13px;font-weight:500;">执行中</span>`
      : `<span class="status-dot status-dot--ok"></span><span style="flex:1">${esc(trace.summary)}</span>`;

    return `
      <details class="work-trace" data-trace-id="${esc(msgId)}" ${openAttr}>
        <summary>${summaryContent}</summary>
        <div class="work-trace-steps">
          ${(trace.steps || []).map((s) => `
            <div class="work-trace-step">
              <span class="work-trace-kind">${esc(s.kind)}</span>
              <span>${esc(s.text)}</span>
            </div>
          `).join('')}
        </div>
      </details>
    `;
  }

  /* Compact Single-Row Subtask Progress List (Replaces Heavy 5-Col Table) */
  function renderDelegationSection(state, ch, vocab) {
    const del = ch.delegation;
    if (!del) return '';
    const doneCount = del.subtasks.filter((t) => t.status === 'done').length;

    return `
      <div class="flat-section">
        <div class="flat-section-head">
          <div class="flex-row">
            ${vocab.isOffice ? icon('doc') : icon('worktree')}
            <strong>${esc(del.title)}</strong>
            <span class="meta-dot muted mono" style="font-size:13px;">${esc(del.tier)}</span>
          </div>
          <span class="muted mono" style="font-size:13px;">${doneCount} / ${del.subtasks.length} 已完成</span>
        </div>
        <div class="delegation-list">
          ${del.subtasks.map((sub) => {
            const r = getRole(state, sub.roleId);
            const stageLabel = sub.status === 'paused' ? '已暂停' : (sub.stageText || (sub.status === 'done' ? '已完成' : '排队中'));
            const shortModel = sub.model.replace(/^claude-/, '');
            return `
              <div class="delegation-row" title="${esc(sub.worktree)} · ${esc(sub.verifyCmd)}">
                <div class="delegation-row-main">
                  <span class="status-dot ${statusDotClass(sub.status)}"></span>
                  ${monogram(r.monogram, false, 'sm')}
                  <span class="delegation-row-title">${esc(sub.title)}</span>
                </div>
                <div class="delegation-row-meta">
                  <span class="mono hide-compact">${esc(shortModel)}</span>
                  <span>${esc(stageLabel)}</span>
                  ${sub.status === 'running'
                    ? `<button type="button" class="btn btn--ghost btn--sm" data-action="toggle-subtask-pause" data-subtask-id="${esc(sub.id)}">${icon('pause')} 暂停</button>`
                    : sub.status === 'paused'
                      ? `<button type="button" class="btn btn--ghost btn--sm" data-action="toggle-subtask-pause" data-subtask-id="${esc(sub.id)}">${icon('play')} 续跑</button>`
                      : ''}
                  <button type="button" class="btn btn--ghost btn--sm" data-action="focus-subtask" data-channel-id="${esc(ch.id)}" data-role-code="${esc(r.monogram)}">${vocab.splitTabLabel}</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  function renderChangedFilesSection(state, files, vocab) {
    if (!files || files.length === 0) return '';
    const totalAdd = files.reduce((a, f) => a + f.added, 0);
    const totalDel = files.reduce((a, f) => a + f.removed, 0);
    return `
      <div class="flat-section">
        <div class="flat-section-head">
          <span class="flex-row">${icon('diff')} <strong>${vocab.isOffice ? '已修订文档' : '已变更文件'} (${files.length})</strong><span class="muted">点击定位右侧</span></span>
          <span class="flex-row" style="gap:6px;">
            <span class="diff-stat-add">+${totalAdd}</span>
            <span class="diff-stat-del">-${totalDel}</span>
          </span>
        </div>
        <div>
          ${files.map((f) => {
            const focused = state.focusedDiffFile === f.path;
            const { base, dir } = splitPath(f.path);
            return `
              <button type="button" class="changed-file-row ${focused ? 'is-focused' : ''}" data-action="focus-diff-file" data-file-path="${esc(f.path)}">
                <span class="changed-file-path">
                  ${monogram(f.role, false, 'sm')}
                  <span class="file-basename">${esc(base)}</span>
                  ${dir ? `<span class="file-dirname">${esc(dir)}</span>` : ''}
                </span>
                <span class="flex-row" style="gap:8px;flex-shrink:0;">
                  <span class="muted mono" style="font-size:13px;">${f.status === 'added' ? '新增' : '修改'}</span>
                  <span class="diff-stat-add">+${f.added}</span>
                  <span class="diff-stat-del">-${f.removed}</span>
                </span>
              </button>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  function renderPermissionSurface(state, perm) {
    if (!perm) return '';
    const decision = state.permissionDecisions[perm.id];
    const r = getRole(state, perm.roleId);

    if (decision) {
      const denied = decision === 'deny';
      const label = decision === 'allow_once' ? '已单次放行' : decision === 'allow_session' ? '已授权本轮信任' : '已拒绝写入并保持沙箱隔离';
      return `
        <div class="perm-surface ${denied ? 'perm-surface--denied' : 'perm-surface--resolved'}">
          <div class="flex-between">
            <span class="flex-row">
              ${icon('shield')}
              <strong>权限审批已裁决 · ${esc(label)}</strong>
            </span>
            <span class="muted mono" style="font-size:13px;">${esc(perm.targetPath)}</span>
          </div>
        </div>
      `;
    }

    return `
      <div class="perm-surface" role="region" aria-label="沙箱权限审批单">
        <div class="flex-between" style="flex-wrap:wrap;">
          <span class="flex-row">
            ${icon('shieldAlert')}
            <strong>${esc(perm.action)}</strong>
            <span class="alert-pill alert-pill--warn">等待人工裁决</span>
          </span>
          <span class="flex-row muted" style="font-size:13px;">
            ${monogram(r.monogram, false, 'sm')}
            <span>${esc(r.name)} 已挂起</span>
          </span>
        </div>
        <div class="secondary" style="font-size:13px;max-width:65ch;">${esc(perm.reason)}</div>
        <div class="perm-cmd">${esc(perm.commandPreview)}</div>
        <div class="flex-row" style="flex-wrap:wrap;">
          <button type="button" class="btn btn--primary btn--sm" data-action="resolve-permission" data-perm-id="${esc(perm.id)}" data-decision="allow_once">${icon('check')} 单次放行</button>
          <button type="button" class="btn btn--sm" data-action="resolve-permission" data-perm-id="${esc(perm.id)}" data-decision="allow_session">本轮信任</button>
          <button type="button" class="btn btn--ghost btn--sm" data-action="resolve-permission" data-perm-id="${esc(perm.id)}" data-decision="deny">${icon('close')} 拒绝并保持隔离</button>
        </div>
      </div>
    `;
  }

  function renderEmptyState(state, ch, ws, vocab) {
    const sc = getScenario(state, state.activeScenarioId);
    const starters = ch.type === 'rfc'
      ? (vocab.isOffice
          ? [
              { title: '发起红蓝评审：企业私有化买断 vs 年度订阅', prompt: '请蓝军、红军与风险官围绕“企业版私有化定价”展开第一轮红蓝对抗，重点审查采购合规阻力。' },
              { title: '产品战略边界挑刺：个人版免费边界定义', prompt: '请对个人版永久开源免费策略做红队压力测试，找出潜在商业化侵蚀风险。' }
            ]
          : [
              { title: '发起红蓝架构评审：多智能体沙箱隔离边界', prompt: '请蓝军提出跨平台零污染沙箱挂载方案，红军针对 Windows NTFS Junction 权限与进程泄漏进行质询。' },
              { title: '边界挑刺：SQLite WAL 外部并发只读保护', prompt: '请对 NativeSessionIndexer 只读扫描 6 类工具本地数据库的并发安全性进行红队审计。' }
            ])
      : (vocab.isOffice
          ? [
              { title: '联合修订 Q4 商业化 PRD 与定价对照表', prompt: '请结合当前业务场景，检查 q4-prd-v2.md 中的定价与隐私合规条款，并输出逐行修订对比。' },
              { title: '生成高管一页纸决策摘要（严禁虚构指标）', prompt: '基于目录内现有文档提炼一页纸决策摘要，无法实测的财务数据统一保留占位标记。' },
              { title: '交叉审查数据本地化 SLA 承诺边界', prompt: '请 DA 角色直连核查 pricing-matrix.md 中的零云端上传表述，标出可能引发法务歧义的句子。' }
            ]
          : [
              { title: '模拟完整多角色委派 + 实时点亮回执验证', prompt: '为 captureTurnSnapshot 补充空仓库首次提交兜底保护，触发现代 Web 前端规范核验并实时刷新 Last Turn Diff。' },
              { title: '单兵直连修复边界异常（跳过规划器零开销）', prompt: '直连检查 ws-auth.ts 断线重连游标越界问题，补齐单测并推送 Working Tree Diff。' },
              { title: '扫描本机 6 类 Agent 配置并核对同步冲突', prompt: '检查当前仓库 CLAUDE.md 与 AGENTS.md 的桥接状态，确认不存在规则静默屏蔽。' }
            ]);

    return `
      <div class="empty-composer-state">
        <div class="flex-between" style="flex-wrap:wrap;gap:12px;">
          <div>
            <h2>${ch.type === 'rfc' ? '准备开启新一轮多视角评审' : (vocab.isOffice ? '直接开始协作修订文档' : '直接下达研发任务')}</h2>
            <p class="secondary" style="margin:6px 0 0;font-size:14px;">
              当前工作空间：<strong>${esc(ws.name)}</strong>
              ${sc ? ` · 已热挂载场景 <strong class="accent-text">${esc(sc.name)}</strong>（沙箱隔离）` : ' · 未挂载业务场景（仅基线规则）'}
            </p>
          </div>
          <div class="segmented" role="group" aria-label="切换对话模式">
            <button type="button" class="segmented-btn" data-action="switch-empty-mode" data-mode="thread" aria-pressed="${ch.type === 'thread' ? 'true' : 'false'}">普通任务</button>
            <button type="button" class="segmented-btn" data-action="switch-empty-mode" data-mode="rfc" aria-pressed="${ch.type === 'rfc' ? 'true' : 'false'}">红蓝评审室</button>
          </div>
        </div>

        <div class="starter-grid">
          ${starters.map((st) => `
            <button type="button" class="starter-item" data-action="run-starter" data-prompt="${esc(st.prompt)}">
              <span>${esc(st.title)}</span>
              <span class="muted">${icon('handoff')}</span>
            </button>
          `).join('')}
        </div>
      </div>
    `;
  }

  function renderCenterStream(state) {
    const ch = getChannel(state);
    const ws = getWorkspace(state, ch.workspaceId);
    const vocab = getVocab(ws);
    const container = document.getElementById('center-stream');

    let html = '<div class="stream-inner">';

    if (ch.type === 'rfc' && ch.seats) {
      html += `
        <div class="rfc-strip">
          <div class="flex-row" style="flex-wrap:wrap;gap:14px;">
            <span class="muted" style="font-size:13px;">评审席位（只读探查，严禁写入）</span>
            ${ch.seats.map((s) => {
              const r = getRole(state, s.roleId);
              return `
                <span class="flex-row" style="gap:6px;font-size:13px;">
                  ${monogram(r.monogram, r.canDelegate, 'sm')}
                  <strong>${esc(r.name)}</strong>
                  <span class="muted">${esc(s.stance)}</span>
                </span>
              `;
            }).join('')}
          </div>
        </div>
      `;
    }

    if (ch.messages.length === 0) {
      html += renderEmptyState(state, ch, ws, vocab);
    }

    for (const msg of ch.messages) {
      if (msg.sender === 'user') {
        html += `
          <article class="turn-entry turn-entry--user">
            ${msg.anchors && msg.anchors.length ? `
              <div class="flex-row" style="flex-wrap:wrap;gap:6px;">
                ${msg.anchors.map((a) => `<span class="alert-pill alert-pill--accent mono">${esc(splitPath(a.filePath).base)}:L${a.lineNo}</span>`).join('')}
              </div>
            ` : ''}
            <div class="turn-body">${formatInlineMd(msg.text)}</div>
            <div class="muted mono" style="font-size:13px;text-align:right;opacity:0.75;">${esc(msg.timestamp)}</div>
          </article>
        `;
      } else if (msg.sender === 'director') {
        html += `
          <article class="turn-entry turn-entry--director">
            <div class="turn-header">
              <span class="turn-author">
                ${icon('director')}
                <span>场外导演指令</span>
                <span class="turn-meta">仅注入上下文，不作为台词直接回复</span>
              </span>
              <span class="muted mono" style="font-size:13px;">${esc(msg.timestamp)}</span>
            </div>
            <div class="turn-body">${formatInlineMd(msg.text)}</div>
          </article>
        `;
      } else {
        const r = getRole(state, msg.roleId);
        html += `
          <article class="turn-entry">
            <div class="turn-header">
              <span class="turn-author">
                ${monogram(r.monogram, r.canDelegate)}
                <span>${esc(r.name)}</span>
                ${msg.stance ? `<span class="accent-text" style="font-weight:500;">· ${esc(msg.stance)}</span>` : ''}
                <span class="turn-meta mono">${esc(msg.adapter || r.adapter)} · ${esc(msg.model || r.model)}</span>
              </span>
              <span class="muted mono" style="font-size:13px;">${esc(msg.timestamp)}</span>
            </div>

            ${msg.rebuttalTarget ? `
              <div class="rebuttal-quote">
                <span class="muted mono" style="font-size:13px;margin-right:6px;">质询 ${esc(msg.rebuttalTarget.author)}</span>
                <span>“${esc(msg.rebuttalTarget.quote)}”</span>
              </div>
            ` : ''}

            ${renderWorkTrace(msg.workTrace, msg.id)}

            ${msg.streamingSkeleton ? `
              <div class="skeleton-block" aria-label="智能体正在生成响应">
                <div class="skeleton-line" style="width:92%;"></div>
                <div class="skeleton-line" style="width:76%;"></div>
                <div class="skeleton-line" style="width:54%;"></div>
              </div>
            ` : `<div class="turn-body">${formatInlineMd(msg.text)}</div>`}

            ${msg.showDelegationTable ? renderDelegationSection(state, ch, vocab) : ''}
            ${renderChangedFilesSection(state, msg.changedFiles, vocab)}
            ${renderPermissionSurface(state, msg.permissionRequest)}
          </article>
        `;
      }
    }

    if (ch.type === 'rfc' && ch.messages.length > 0) {
      html += `
        <div class="rfc-strip">
          <span class="secondary" style="font-size:13px;">
            ${ch.consensusLocked ? '架构决议已锁定，可直接转交主控角色启动执行。' : '当前处于红蓝交叉质询阶段，可继续追问或收敛决议'}
          </span>
          <div class="flex-row">
            <button type="button" class="btn btn--sm" data-action="rfc-next-round">${icon('refresh')} 下一轮质询</button>
            <button type="button" class="btn btn--primary btn--sm" data-action="rfc-synthesize">${icon('lock')} 收敛并锁定决议</button>
          </div>
        </div>
      `;

      if (ch.consensusLocked && ch.consensusCard) {
        const cc = ch.consensusCard;
        html += `
          <section class="consensus-surface" aria-label="锁定架构决议">
            <div class="flex-between" style="flex-wrap:wrap;">
              <div class="flex-row">
                <span class="alert-pill alert-pill--accent mono">CONSENSUS LOCKED</span>
                <strong>${esc(cc.title)}</strong>
              </div>
              <span class="muted" style="font-size:13px;">绑定场景：${esc(cc.scenarioName)}</span>
            </div>
            <div class="stack-sm" style="font-size:14px;max-width:65ch;">
              ${cc.decisions.map((d) => `<div class="secondary">• ${esc(d)}</div>`).join('')}
              <div class="muted" style="font-size:13px;margin-top:4px;">排除范围：${esc(cc.excluded)}</div>
              <div class="muted mono" style="font-size:13px;">关联路径：${esc(cc.paths.join(', '))}</div>
            </div>
            <div class="flex-between" style="padding-top:8px;border-top:1px solid var(--border-hairline);">
              <span class="muted" style="font-size:13px;">转交后保留双向溯源并自动继承当前场景包</span>
              <button type="button" class="btn btn--primary" data-action="rfc-handoff-planner">${icon('handoff')} 转交主控启动执行</button>
            </div>
          </section>
        `;
      }
    }

    if (state.queuedMessages.length > 0) {
      html += `
        <div class="rfc-strip">
          <span class="flex-row" style="font-size:13px;">
            ${icon('queue')}
            <span>已排队指令 (${state.queuedMessages.length})：${esc(state.queuedMessages[state.queuedMessages.length - 1])}</span>
          </span>
        </div>
      `;
    }

    html += '</div>';
    container.innerHTML = html;
  }

  /* Hero Loop #1 + #4: Unified Active Scenario × Receipt Rail + Micro-Capsule Composer */
  function renderComposer(state) {
    const ch = getChannel(state);
    const ws = getWorkspace(state, ch.workspaceId);
    const vocab = getVocab(ws);
    const role = getRole(state, state.selectedRoleId);
    const activeModel = state.sessionModelOverride || role.model;
    const shortModel = activeModel.replace(/^claude-/, '').replace(/^[^/]+\//, '');
    const sc = getScenario(state, state.activeScenarioId);
    const rec = ch.contextReceipt;
    const mount = document.getElementById('composer-mount');

    const isoLabel = vocab.isOffice && state.isolationMode === 'local'
      ? '原地读写'
      : (state.isolationMode === 'worktree' ? 'Worktree' : 'Local');

    const placeholder = state.directorMode
      ? '输入场外导演指令（将注入各席位上下文，不直接作为台词回复）…'
      : ch.type === 'rfc'
        ? '插话追问、@某席位角色，或按 Ctrl+Enter 发起下一轮交锋…'
        : role.canDelegate
          ? `向 ${role.name} 下达任务（主控模式 · 按复杂度自动直答或异构委派）…`
          : `直连 ${role.name}（零规划器开销 · 直接执行修改）…`;

    let railHtml = '';
    if (sc) {
      const items = rec && rec.items ? rec.items : [];
      const verifiedCount = items.filter((i) => i.status === 'verified_used').length;
      const totalCount = items.length || (sc.memoryBlockIds.length + sc.mcpMounts.length + sc.roleSkillGrants.length);

      railHtml = `
        <div class="scenario-rail" aria-label="当前业务场景动态装配与回执状态">
          <div class="scenario-rail-left">
            <span class="status-dot status-dot--run"></span>
            <span class="scenario-rail-name">${esc(sc.name)}</span>
            <div class="scenario-rail-items">
              ${items.slice(0, 3).map((it) => `
                <span class="receipt-chip ${it.status === 'verified_used' ? 'receipt-chip--verified' : ''}" title="${esc(it.name)}">
                  ${it.status === 'verified_used' ? icon('check') : '<span aria-hidden="true">○</span>'}
                  <span class="receipt-chip-label">${esc(it.name)}</span>
                </span>
              `).join('')}
            </div>
          </div>
          <button type="button" class="btn btn--ghost btn--sm" popovertarget="pop-receipt" style="color:var(--accent);font-weight:500;">
            <span>回执 ${verifiedCount}/${totalCount} 已验证</span>
            ${icon('chevronDown')}
          </button>
        </div>
      `;
    }

    mount.innerHTML = `
      <div class="composer-frame">
        ${railHtml}
        <div class="composer-box">
          ${state.composerAnchors.length > 0 ? `
            <div class="composer-anchors" aria-label="行级批注返工锚点">
              ${state.composerAnchors.map((a) => `
                <span class="anchor-pill">
                  <span class="mono">${esc(splitPath(a.filePath).base)}:L${a.lineNo}</span>
                  <span>${esc(a.comment)}</span>
                  <button type="button" data-action="remove-anchor" data-anchor-id="${esc(a.id)}" aria-label="移除批注">${icon('close')}</button>
                </span>
              `).join('')}
            </div>
          ` : ''}

          <textarea id="composer-input" class="composer-textarea" rows="2" placeholder="${esc(placeholder)}" aria-label="任务指令输入框">${esc(state.composerText)}</textarea>

          <div class="composer-footer">
            <div class="composer-capsules">
              <button type="button" class="capsule-btn" popovertarget="pop-isolation" title="切换工作区隔离模式">
                ${state.isolationMode === 'worktree' ? icon('worktree') : icon('folder')}
                <span>${esc(isoLabel)}</span>
                ${icon('chevronDown')}
              </button>

              <button type="button" class="capsule-btn ${sc ? 'is-active' : ''}" popovertarget="pop-scenario" title="切换业务场景动态沙箱叠加层">
                ${icon('scenario')}
                <span>${sc ? '切换场景' : '挂载场景'}</span>
                ${icon('chevronDown')}
              </button>

              ${ch.type === 'rfc' ? `
                <button type="button" class="capsule-btn ${state.directorMode ? 'is-active' : ''}" data-action="toggle-director-mode">
                  ${icon('director')}
                  <span>${state.directorMode ? '导演: 开' : '导演指令'}</span>
                </button>
              ` : ''}
            </div>

            <div class="composer-capsules">
              <button type="button" class="capsule-btn" popovertarget="pop-role" title="切换主控委派角色或直连专项角色及模型 (${esc(activeModel)})">
                ${monogram(role.monogram, role.canDelegate, 'sm')}
                <span class="capsule-role-label">${esc(role.name)}</span>
                <span class="capsule-model-label">${esc(shortModel)}</span>
                ${icon('chevronDown')}
              </button>

              ${state.isRunning ? `
                <button type="button" class="btn btn--sm" data-action="steer-run" title="立即注入盘中纠偏">${icon('steer')} 纠偏</button>
                <button type="button" class="btn btn--sm" data-action="queue-run" title="本轮结束后追加">${icon('queue')} 排队</button>
                <button type="button" class="btn btn--primary btn--sm" data-action="stop-run">${icon('stop')} 中止</button>
              ` : `
                <button type="button" class="btn btn--primary btn--sm" data-action="send-message">
                  ${icon('send')} ${state.directorMode ? '注入' : '发送'}
                </button>
              `}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  /* Streamlined 2-Row Right Diff / Document Review Pane */
  function renderDiffPane(state) {
    const pane = document.getElementById('diff-pane');
    const resizer = document.getElementById('pane-resizer');
    const ws = getWorkspace(state, state.activeWorkspaceId);
    const vocab = getVocab(ws);

    pane.classList.toggle('is-collapsed', state.diffPaneCollapsed);
    resizer.classList.toggle('is-hidden', state.diffPaneCollapsed);
    pane.style.width = `${state.diffPaneWidth}px`;

    const wsDiffs = state.diffs[ws.id] || {};
    const allPaths = Object.keys(wsDiffs);

    const matchingEntries = allPaths
      .map((path) => ({ path, data: wsDiffs[path] }))
      .filter(({ data }) => {
        if (state.activeDiffScope === 'all_plan') return true;
        if (state.activeDiffScope.startsWith('role:')) {
          const code = state.activeDiffScope.slice(5);
          return data.role === code || data.scopes.includes(state.activeDiffScope);
        }
        return data.scopes.includes(state.activeDiffScope);
      });

    const totalAdd = matchingEntries.reduce((s, e) => s + e.data.added, 0);
    const totalDel = matchingEntries.reduce((s, e) => s + e.data.removed, 0);
    const roleCodes = [...new Set(allPaths.map((p) => wsDiffs[p].role))];

    const scopeOptions = [
      { id: 'last_turn', label: vocab.scopeLastTurn, tip: vocab.isOffice ? '仅对比本轮新增修订' : '对比运行前 git write-tree 快照，聚焦本轮净增量' },
      ...roleCodes.map((c) => ({ id: `role:${c}`, label: `${vocab.scopeRolePrefix}${c}`, tip: `仅查看 ${c} 的独立产出` })),
      { id: 'all_plan', label: vocab.scopeAllPlan, tip: vocab.isOffice ? '查看全部协同修订汇总' : '查看集成工作树对比主分支的全量变更' },
      { id: 'working_tree', label: vocab.scopeWorkingTree, tip: vocab.isOffice ? '当前目录实时未归档草稿' : '工作区已暂存、未暂存与未追踪新文件' }
    ];

    let bodyHtml = '';
    if (matchingEntries.length === 0) {
      bodyHtml = `
        <div class="muted" style="text-align:center;padding:40px 16px;font-size:13px;">
          当前作用域暂无变更，可切换上方作用域查看全部修改。
        </div>
      `;
    } else {
      for (const { path, data } of matchingEntries) {
        const fileDecision = state.diffFileDecisions[path];
        const isFocused = state.focusedDiffFile === path;
        const { base, dir } = splitPath(path);

        bodyHtml += `
          <div class="diff-file-block ${isFocused ? 'is-focused' : ''}" data-diff-card="${esc(path)}">
            <div class="diff-file-head">
              <div class="changed-file-path" style="flex:1;" title="${esc(path)}">
                ${monogram(data.role, false, 'sm')}
                <span class="file-basename">${esc(base)}</span>
                ${dir ? `<span class="file-dirname">${esc(dir)}</span>` : ''}
              </div>
              <div class="flex-row" style="gap:6px;flex-shrink:0;">
                <span class="diff-stat-add">+${data.added}</span>
                <span class="diff-stat-del">-${data.removed}</span>
                ${fileDecision
                  ? `<span class="muted mono" style="font-size:13px;">${fileDecision === 'kept' ? vocab.keepLabel : vocab.revertLabel}</span>
                     <button type="button" class="btn btn--ghost btn--sm" data-action="reset-file-decision" data-file-path="${esc(path)}" title="撤销">${icon('undo')}</button>`
                  : `<button type="button" class="btn btn--ghost btn--sm" data-action="keep-file" data-file-path="${esc(path)}">${vocab.keepLabel}</button>
                     <button type="button" class="btn btn--ghost btn--sm" data-action="revert-file" data-file-path="${esc(path)}">${vocab.revertLabel}</button>`}
              </div>
            </div>

            <div class="diff-file-body" style="${fileDecision === 'reverted' ? 'opacity:0.42;' : ''}">
              ${data.hunks.map((hunk) => {
                const hunkDecision = state.diffHunkDecisions[hunk.id];
                return `
                  <div class="diff-hunk-bar">
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(hunk.header)}</span>
                    <span class="flex-row" style="gap:4px;flex-shrink:0;">
                      ${hunkDecision
                        ? `<span class="muted">${hunkDecision === 'kept' ? vocab.keepLabel : vocab.revertLabel}</span>`
                        : `<button type="button" class="btn btn--ghost btn--sm" data-action="keep-hunk" data-hunk-id="${esc(hunk.id)}">${vocab.keepLabel}</button>
                           <button type="button" class="btn btn--ghost btn--sm" data-action="revert-hunk" data-hunk-id="${esc(hunk.id)}">${vocab.revertLabel}</button>`}
                    </span>
                  </div>
                  ${state.diffViewMode === 'unified'
                    ? renderUnifiedLines(state, path, hunk.lines)
                    : renderSplitLines(state, path, hunk.lines)}
                `;
              }).join('')}
            </div>
          </div>
        `;
      }
    }

    pane.innerHTML = `
      <div class="diff-header">
        <div class="flex-row" style="gap:8px;">
          <strong style="font-size:14px;">${vocab.paneTitle}</strong>
          <span class="diff-stat-add">+${totalAdd}</span>
          <span class="diff-stat-del">-${totalDel}</span>
        </div>
        <div class="flex-row" style="gap:6px;">
          <button type="button" class="btn btn--ghost btn--sm" popovertarget="pop-open-editor" title="在本地编辑器中打开精细手改">
            ${icon('external')} 打开
          </button>
          <button type="button" class="btn btn--primary btn--sm" data-action="apply-to-main" ${state.planMerged ? 'disabled' : ''}>
            ${icon('check')} ${state.planMerged ? vocab.applyDone : vocab.applyCta}
          </button>
        </div>
      </div>

      <div class="diff-toolbar">
        <select class="filter-select" style="height:28px;min-width:0;flex:1;max-width:250px;" data-action="select-diff-scope" aria-label="选择审阅作用域">
          ${scopeOptions.map((opt) => `
            <option value="${esc(opt.id)}" ${state.activeDiffScope === opt.id ? 'selected' : ''}>${esc(opt.label)}</option>
          `).join('')}
        </select>
        <div class="segmented" role="group" aria-label="对比视图模式">
          <button type="button" class="segmented-btn" data-action="set-diff-mode" data-mode="unified" aria-pressed="${state.diffViewMode === 'unified' ? 'true' : 'false'}">${vocab.viewUnified}</button>
          <button type="button" class="segmented-btn" data-action="set-diff-mode" data-mode="split" aria-pressed="${state.diffViewMode === 'split' ? 'true' : 'false'}">${vocab.viewSplit}</button>
        </div>
      </div>

      <div class="diff-body scroller-xy">
        ${bodyHtml}
      </div>
    `;
  }

  function renderUnifiedLines(state, filePath, lines) {
    let rows = '';
    for (const ln of lines) {
      const cls = ln.type === 'add' ? 'diff-line--add' : ln.type === 'del' ? 'diff-line--del' : '';
      const sign = ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' ';
      const lineNum = ln.newNo ?? ln.oldNo ?? '';
      const isDraftTarget = state.inlineCommentDraft &&
        state.inlineCommentDraft.filePath === filePath &&
        state.inlineCommentDraft.lineNo === lineNum;

      rows += `
        <tr class="diff-line ${cls}">
          <td class="diff-ln">${ln.oldNo ?? ''}</td>
          <td class="diff-ln">
            <span>${ln.newNo ?? ''}</span>
            <button type="button" class="diff-line-add-btn" data-action="open-line-comment" data-file-path="${esc(filePath)}" data-line-no="${lineNum}" title="悬停添加行批注">+</button>
          </td>
          <td class="diff-sign">${sign}</td>
          <td class="diff-code">${esc(ln.text)}</td>
        </tr>
      `;

      if (isDraftTarget) {
        rows += `
          <tr>
            <td colspan="4" style="padding:0;">
              <form class="diff-inline-comment" data-action="submit-line-comment">
                <div class="flex-between">
                  <span class="mono" style="font-size:13px;">批注锚点 ${esc(splitPath(filePath).base)}:L${lineNum}</span>
                  <button type="button" class="btn btn--ghost btn--sm" data-action="cancel-line-comment">取消</button>
                </div>
                <input id="inline-comment-input" type="text" placeholder="输入修改意见，确认后自动填入底部输入框…" autofocus>
                <div class="flex-row" style="justify-content:flex-end;">
                  <button type="submit" class="btn btn--primary btn--sm">添加至返工输入框</button>
                </div>
              </form>
            </td>
          </tr>
        `;
      }
    }
    return `<table class="diff-code-table"><tbody>${rows}</tbody></table>`;
  }

  function renderSplitLines(state, filePath, lines) {
    let html = '<div class="diff-split-grid">';
    for (const ln of lines) {
      const leftLine = ln.type === 'add' ? '' : ln.text;
      const rightLine = ln.type === 'del' ? '' : ln.text;
      const leftCls = ln.type === 'del' ? 'diff-line--del' : '';
      const rightCls = ln.type === 'add' ? 'diff-line--add' : '';
      const lineNum = ln.newNo ?? ln.oldNo ?? '';

      html += `
        <div class="diff-split-cell diff-split-cell--left ${leftCls}">
          <span class="diff-ln">${ln.oldNo ?? ''}</span>
          <span class="diff-code">${esc(leftLine)}</span>
        </div>
        <div class="diff-split-cell diff-line ${rightCls}">
          <span class="diff-ln">
            ${ln.newNo ?? ''}
            <button type="button" class="diff-line-add-btn" data-action="open-line-comment" data-file-path="${esc(filePath)}" data-line-no="${lineNum}" title="添加行批注">+</button>
          </span>
          <span class="diff-code">${esc(rightLine)}</span>
        </div>
      `;
    }
    html += '</div>';

    if (state.inlineCommentDraft &&
        state.inlineCommentDraft.filePath === filePath &&
        lines.some((ln) => (ln.newNo ?? ln.oldNo) === state.inlineCommentDraft.lineNo)) {
      const d = state.inlineCommentDraft;
      html += `
        <form class="diff-inline-comment" data-action="submit-line-comment">
          <div class="flex-between">
            <span class="mono" style="font-size:13px;">批注锚点 ${esc(splitPath(filePath).base)}:L${d.lineNo}</span>
            <button type="button" class="btn btn--ghost btn--sm" data-action="cancel-line-comment">取消</button>
          </div>
          <input id="inline-comment-input" type="text" placeholder="输入修改意见并回填底部输入框…" autofocus>
          <div class="flex-row" style="justify-content:flex-end;">
            <button type="submit" class="btn btn--primary btn--sm">添加至返工输入框</button>
          </div>
        </form>
      `;
    }

    return html;
  }

  function renderPopovers(state) {
    const ch = getChannel(state);
    const ws = getWorkspace(state, ch.workspaceId);

    const popIso = document.getElementById('pop-isolation');
    popIso.innerHTML = `
      <div class="pop-section-title">运行目录与隔离方式</div>
      <button type="button" class="pop-item ${state.isolationMode === 'worktree' ? 'is-selected' : ''}" data-action="set-isolation" data-mode="worktree">
        <div>
          <div style="font-weight:500;">Worktree 隔离工作树</div>
          <div class="muted" style="font-size:13px;">Detached HEAD 双层隔离 · 自动同步 .worktreeinclude</div>
        </div>
        ${state.isolationMode === 'worktree' ? icon('check') : ''}
      </button>
      <button type="button" class="pop-item ${state.isolationMode === 'local' ? 'is-selected' : ''}" data-action="set-isolation" data-mode="local">
        <div>
          <div style="font-weight:500;">Local 原地目录直改</div>
          <div class="muted" style="font-size:13px;">直接编辑当前目录 · 适合快速微调与办公文件夹</div>
        </div>
        ${state.isolationMode === 'local' ? icon('check') : ''}
      </button>
      ${ws.kind === 'folder' ? `
        <div class="pop-divider"></div>
        <button type="button" class="pop-item" data-action="silent-git-init">
          <div>
            <div style="font-weight:500;">开启并发隔离保护（静默 git init）</div>
            <div class="muted" style="font-size:13px;">为普通文档目录启用隔离副本与快照还原</div>
          </div>
          ${icon('worktree')}
        </button>
      ` : ''}
    `;

    const popSc = document.getElementById('pop-scenario');
    popSc.innerHTML = `
      <div class="pop-section-title">业务场景动态沙箱叠加层</div>
      <button type="button" class="pop-item ${!state.activeScenarioId ? 'is-selected' : ''}" data-action="set-scenario" data-scenario-id="">
        <div>
          <div style="font-weight:500;">未启用业务场景</div>
          <div class="muted" style="font-size:13px;">仅加载仓库基线规则与角色固有资产</div>
        </div>
        ${!state.activeScenarioId ? icon('check') : ''}
      </button>
      <div class="pop-divider"></div>
      ${state.scenarios.map((s) => `
        <button type="button" class="pop-item ${state.activeScenarioId === s.id ? 'is-selected' : ''}" data-action="set-scenario" data-scenario-id="${esc(s.id)}">
          <div>
            <div style="font-weight:500;">${esc(s.name)}</div>
            <div class="muted mono" style="font-size:13px;">${esc(s.badge)} · ${s.memoryBlockIds.length} 记忆 · ${s.mcpMounts.length} MCP · ${s.roleSkillGrants.length} 技能</div>
          </div>
          ${state.activeScenarioId === s.id ? icon('check') : ''}
        </button>
      `).join('')}
      <div class="pop-divider"></div>
      <div class="flex-between" style="padding:2px 4px;">
        <button type="button" class="btn btn--ghost btn--sm" popovertarget="pop-receipt">查看调用回执</button>
        <button type="button" class="btn btn--ghost btn--sm" data-action="open-settings" data-section="scenarios">管理场景 →</button>
      </div>
    `;

    const popRec = document.getElementById('pop-receipt');
    const rec = ch.contextReceipt;
    if (rec) {
      popRec.innerHTML = `
        <div class="pop-section-title">上下文装配与调用验证回执 · ${esc(rec.runId)}</div>
        <div style="padding:2px 8px 8px;font-size:14px;color:var(--text-secondary);">
          场景：<strong>${esc(rec.scenarioName)}</strong> · 驱动 ${esc(rec.driver)}
        </div>
        <div style="border-top:1px solid var(--border-hairline);">
          ${rec.items.map((item) => `
            <div style="padding:9px 8px;border-bottom:1px solid var(--border-hairline);">
              <div class="flex-between">
                <span class="flex-row" style="gap:6px;font-weight:500;font-size:14px;">
                  <span class="status-dot ${statusDotClass(item.status)}"></span>
                  <span>${esc(item.name)}</span>
                </span>
                <span class="${item.status === 'verified_used' ? 'alert-pill alert-pill--accent' : 'muted mono'}" style="font-size:13px;">
                  ${item.status === 'verified_used' ? 'Verified' : 'Mounted'}
                </span>
              </div>
              <div class="muted mono" style="font-size:13px;margin-top:2px;">${esc(item.sizeLabel)} → ${esc(item.target)}</div>
              <div class="secondary" style="font-size:14px;margin-top:3px;">${esc(item.evidence)}</div>
              ${item.type === 'skill' && item.grantMode === 'ephemeral_session' ? `
                <div style="margin-top:6px;">
                  <button type="button" class="btn btn--sm" data-action="promote-skill" data-role-id="${esc(item.roleId)}" data-skill-id="${esc(item.id)}">
                    ${icon('checkCircle')} 固化为角色永久技能
                  </button>
                </div>
              ` : ''}
            </div>
          `).join('')}
        </div>
      `;
    } else {
      popRec.innerHTML = '<div class="pop-section-title">当前对话尚未产生场景回执</div>';
    }

    const popRole = document.getElementById('pop-role');
    const orchestrators = state.roster.filter((r) => r.canDelegate);
    const specialists = state.roster.filter((r) => !r.canDelegate);
    const currentRole = getRole(state, state.selectedRoleId);
    const runtime = state.cliRuntimes.find((rt) => rt.id === currentRole.adapter) || state.cliRuntimes[0];

    popRole.innerHTML = `
      <div class="pop-section-title">主控委派角色 · 按复杂度自动分级调度</div>
      ${orchestrators.map((r) => `
        <button type="button" class="pop-item ${state.selectedRoleId === r.id ? 'is-selected' : ''}" data-action="select-role" data-role-id="${esc(r.id)}">
          <span class="flex-row">
            ${monogram(r.monogram, true, 'sm')}
            <span>
              <div style="font-weight:500;">${esc(r.name)}</div>
              <div class="muted mono" style="font-size:13px;">${esc(r.adapter)} · ${esc(r.model)}</div>
            </span>
          </span>
          ${state.selectedRoleId === r.id ? icon('check') : ''}
        </button>
      `).join('')}

      <div class="pop-divider"></div>
      <div class="pop-section-title">专项直连角色 · 跳过规划器零开销执行</div>
      ${specialists.map((r) => `
        <button type="button" class="pop-item ${state.selectedRoleId === r.id ? 'is-selected' : ''}" data-action="select-role" data-role-id="${esc(r.id)}">
          <span class="flex-row">
            ${monogram(r.monogram, false, 'sm')}
            <span>
              <div style="font-weight:500;">${esc(r.name)}</div>
              <div class="muted mono" style="font-size:13px;">${esc(r.adapter)} · ${esc(r.model)}</div>
            </span>
          </span>
          ${state.selectedRoleId === r.id ? icon('check') : ''}
        </button>
      `).join('')}

      <div class="pop-divider"></div>
      <div class="pop-section-title">本会话模型覆盖（${esc(runtime.name)} 已探测）</div>
      <div style="padding:4px 6px;display:flex;flex-direction:column;gap:8px;">
        <select id="select-session-model" class="filter-select" data-action="override-model" aria-label="本会话模型覆盖">
          ${runtime.models.map((m) => `<option value="${esc(m)}" ${(state.sessionModelOverride || currentRole.model) === m ? 'selected' : ''}>${esc(m)}</option>`).join('')}
        </select>
        <div class="flex-between">
          <span class="muted" style="font-size:13px;">推理强度</span>
          <div class="segmented">
            ${runtime.efforts.map((ef) => `
              <button type="button" class="segmented-btn" data-action="set-effort" data-effort="${esc(ef)}" aria-pressed="${state.sessionEffortOverride === ef ? 'true' : 'false'}">${esc(ef)}</button>
            `).join('')}
          </div>
        </div>
        <div class="flex-between" style="padding-top:4px;border-top:1px solid var(--border-hairline);">
          <span class="muted" style="font-size:13px;">配置角色与本地模型</span>
          <button type="button" class="btn btn--ghost btn--sm" data-action="open-settings" data-section="roster">角色工坊 →</button>
        </div>
      </div>
    `;

    const popEditor = document.getElementById('pop-open-editor');
    popEditor.innerHTML = `
      <div class="pop-section-title">唤起本地编辑器精细手改</div>
      <button type="button" class="pop-item" data-action="open-external-editor" data-editor="Antigravity IDE">
        <span>Google Antigravity 2.0</span><span class="muted mono" style="font-size:13px;">agy</span>
      </button>
      <button type="button" class="pop-item" data-action="open-external-editor" data-editor="Cursor">
        <span>Cursor IDE</span><span class="muted mono" style="font-size:13px;">cursor</span>
      </button>
      <button type="button" class="pop-item" data-action="open-external-editor" data-editor="VS Code">
        <span>Visual Studio Code</span><span class="muted mono" style="font-size:13px;">code</span>
      </button>
    `;

    const popBackups = document.getElementById('pop-backups');
    popBackups.innerHTML = `
      <div class="pop-section-title">配置回滚快照（本地滚动保留 30 份）</div>
      ${state.backups.map((b) => `
        <button type="button" class="pop-item" data-action="restore-backup" data-backup-id="${esc(b.id)}">
          <div>
            <div class="mono" style="font-size:13px;font-weight:500;">${esc(b.target)}</div>
            <div class="muted" style="font-size:13px;">${esc(b.time)} · ${esc(b.note)}</div>
          </div>
          <span class="accent-text" style="font-size:14px;">回滚</span>
        </button>
      `).join('')}
    `;

    const popProj = document.getElementById('pop-project-menu');
    const menuWs = getWorkspace(state, state.projectMenuWsId || state.activeWorkspaceId);
    if (popProj && menuWs) {
      popProj.innerHTML = `
        <div class="pop-section-title">${esc(menuWs.name)}</div>
        <button type="button" class="pop-item" data-action="new-thread" data-ws-id="${esc(menuWs.id)}">
          <span class="flex-row">${icon('editSquare')} <span>新建普通对话</span></span>
        </button>
        <button type="button" class="pop-item" data-action="new-rfc" data-ws-id="${esc(menuWs.id)}">
          <span class="flex-row">${icon('rfc')} <span>新建红蓝方案评审室</span></span>
        </button>
      `;
    }
  }

  global.WorkbenchRenderer = {
    esc,
    splitPath,
    statusDotClass,
    getRole,
    getWorkspace,
    getChannel,
    getScenario,
    getVocab,
    renderTopbar,
    renderSidebar,
    renderCenterHeader,
    renderCenterStream,
    renderComposer,
    renderDiffPane,
    renderPopovers
  };
})(window);
