/* Agent-Delegate v4 — Dimensions 2, 3, 4 Studio Renderer: Clean Selects, Zero Nested Cards, Asymmetric Roster, Honest Metrics */
(function (global) {
  'use strict';

  const { icon, monogram } = global.Icons;
  const { esc, statusDotClass, getRole } = global.WorkbenchRenderer;

  /* ==========================================================================
     Dimension 2: Cross-Tool Native Sessions (Select Filters — Zero Button Walls)
     ========================================================================== */
  function renderSessionsView(state) {
    const container = document.getElementById('view-sessions');
    const q = (state.nativeSessionSearch || '').trim().toLowerCase();

    const filtered = state.nativeSessions.filter((s) => {
      if (state.nativeSessionFilterSource !== 'all' && s.source !== state.nativeSessionFilterSource) return false;
      if (state.nativeSessionFilterEndReason !== 'all' && s.endReason !== state.nativeSessionFilterEndReason) return false;
      if (!q) return true;
      const haystack = [
        s.title, s.cwd, s.sourceLabel, s.nativeSessionId,
        ...s.transcript.map((t) => t.text)
      ].join(' ').toLowerCase();
      return haystack.includes(q);
    });

    const active = filtered.find((s) => s.id === state.selectedNativeSessionId) || filtered[0] || null;

    let detailHtml = '';
    if (!active) {
      detailHtml = `<div class="muted" style="padding:48px 24px;text-align:center;font-size:14px;">没有匹配“${esc(state.nativeSessionSearch)}”的本地历史对话。</div>`;
    } else {
      detailHtml = `
        <div class="view-header" style="background:var(--bg-canvas);">
          <div style="min-width:0;">
            <div class="meta-line" style="margin-bottom:4px;">
              <strong style="color:var(--text-primary);">${esc(active.sourceLabel)}</strong>
              <span class="meta-dot mono" style="font-size:13px;">${esc(active.storageBadge)}</span>
              <span class="meta-dot flex-row" style="gap:5px;">
                <span class="status-dot ${statusDotClass(active.endReason)}"></span>
                <span>${esc(active.endReasonLabel)}</span>
              </span>
            </div>
            <h2>${esc(active.title)}</h2>
            <div class="muted mono" style="font-size:13px;margin-top:4px;">
              ${esc(active.cwd)} · ${active.turnCount} 轮 · ${esc(active.sourcePath)}
            </div>
          </div>

          <div class="flex-row" style="flex-wrap:wrap;flex-shrink:0;">
            <button type="button" class="btn" data-action="native-safe-fork" data-session-id="${esc(active.id)}" ${active.supportsNativeResume ? '' : 'disabled'} title="${active.supportsNativeResume ? esc(active.resumeCmd) : esc(active.resumeBlockedReason || '')}">
              ${icon('fork')} 安全分叉恢复
            </button>
            <button type="button" class="btn btn--primary" data-action="open-briefing-handoff" data-session-id="${esc(active.id)}">
              ${icon('handoff')} 生成简报转交
            </button>
          </div>
        </div>

        ${!active.supportsNativeResume ? `
          <div style="padding:10px 24px;border-bottom:1px solid var(--border-hairline);background:var(--bg-sidebar);font-size:13px;" class="secondary">
            <strong>封闭 IDE 存储提示：</strong>${esc(active.resumeBlockedReason)}
          </div>
        ` : `
          <div style="padding:8px 24px;border-bottom:1px solid var(--border-hairline);background:var(--bg-sidebar);display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <span class="mono secondary" style="font-size:13px;">分叉命令：${esc(active.resumeCmd)}</span>
            ${active.branches.length > 1 ? `
              <div class="flex-row">
                <span class="muted" style="font-size:13px;">对话树分支</span>
                <div class="segmented">
                  ${active.branches.map((b) => `
                    <button type="button" class="segmented-btn mono" data-action="select-native-branch" data-branch="${esc(b)}" aria-pressed="${state.selectedNativeBranch === b ? 'true' : 'false'}">${esc(b)}</button>
                  `).join('')}
                </div>
              </div>
            ` : ''}
          </div>
        `}

        <div class="scroller" style="flex:1;padding:18px 24px;">
          ${active.transcript.map((item) => `
            <div class="session-transcript-item">
              <div class="flex-between" style="margin-bottom:6px;">
                <span class="flex-row" style="font-size:13px;font-weight:600;">
                  <span class="monogram ${item.role === 'user' ? 'monogram--specialist' : 'monogram--orchestrator'} monogram--sm">${item.role === 'user' ? 'ME' : 'AI'}</span>
                  <span>${item.role === 'user' ? '用户历史提问' : esc(active.sourceLabel)}</span>
                  ${item.encryptedReasoning ? '<span class="muted mono" style="font-size:13px;font-weight:400;">· ZDR 加密推理块（只读跳过）</span>' : ''}
                  ${item.compactionFiltered ? `<span class="muted mono" style="font-size:13px;font-weight:400;">· 已过滤 ${item.compactionFiltered} 条合成压缩行</span>` : ''}
                  ${item.interrupted ? '<span class="alert-pill alert-pill--warn">工具中断点</span>' : ''}
                </span>
                <span class="muted mono" style="font-size:13px;">${esc(item.time)}</span>
              </div>
              <div style="font-size:15px;line-height:1.68;">${esc(item.text)}</div>
              ${item.tools && item.tools.length ? `
                <div class="stack-sm" style="margin-top:10px;">
                  ${item.tools.map((t) => `<div class="code-block" style="padding:7px 10px;">${esc(t)}</div>`).join('')}
                </div>
              ` : ''}
            </div>
          `).join('')}

          ${active.branches.length > 1 && state.selectedNativeBranch !== 'main' ? `
            <div class="flat-section" style="max-width:65ch;margin-top:14px;">
              <div class="flat-section-head">
                <strong class="mono">探索分支：${esc(state.selectedNativeBranch)}</strong>
                <span class="muted">沿 parentId 逆向还原</span>
              </div>
              <div class="secondary" style="font-size:14px;">
                已切换至该会话的支线节点 <code>${esc(state.selectedNativeBranch)}</code>，点击右上角「安全分叉恢复」即可从此分支点开启独立续跑而不改动原记录。
              </div>
            </div>
          ` : ''}
        </div>
      `;
    }

    container.innerHTML = `
      <div class="full-view">
        <div class="view-header">
          <div>
            <h2>跨工具历史会话</h2>
            <div class="view-subtitle">严格只读索引本机 6 类编程工具对话，支持 SQLite FTS5 全文检索、原生安全分叉与结构化简报接力</div>
          </div>
          <div class="flex-row">
            <span class="meta-line"><span class="status-dot status-dot--ok"></span><span>只读保护 · FTS5 就绪 · 共 ${state.nativeSessions.length} 条</span></span>
            <button type="button" class="btn" data-action="reindex-sessions">${icon('refresh')} 增量扫描</button>
          </div>
        </div>

        <div class="split-view">
          <div class="list-column">
            <div class="session-filter-bar">
              <div class="search-box">
                ${icon('search')}
                <input id="input-fts-search" class="search-input" type="search" value="${esc(state.nativeSessionSearch)}" placeholder="全文搜索标题、目录、报错或工具日志…">
              </div>
              <div class="session-filter-selects">
                <select class="filter-select" data-action="select-session-source" aria-label="按来源工具筛选">
                  <option value="all" ${state.nativeSessionFilterSource === 'all' ? 'selected' : ''}>全部 6 类工具</option>
                  <option value="claude-code" ${state.nativeSessionFilterSource === 'claude-code' ? 'selected' : ''}>Claude Code</option>
                  <option value="codex" ${state.nativeSessionFilterSource === 'codex' ? 'selected' : ''}>OpenAI Codex</option>
                  <option value="opencode" ${state.nativeSessionFilterSource === 'opencode' ? 'selected' : ''}>OpenCode</option>
                  <option value="pi" ${state.nativeSessionFilterSource === 'pi' ? 'selected' : ''}>Pi v3</option>
                  <option value="cursor" ${state.nativeSessionFilterSource === 'cursor' ? 'selected' : ''}>Cursor IDE</option>
                  <option value="antigravity" ${state.nativeSessionFilterSource === 'antigravity' ? 'selected' : ''}>Antigravity 2.0</option>
                </select>
                <select class="filter-select" data-action="select-session-reason" aria-label="按结束状态筛选">
                  <option value="all" ${state.nativeSessionFilterEndReason === 'all' ? 'selected' : ''}>全部状态</option>
                  <option value="completed" ${state.nativeSessionFilterEndReason === 'completed' ? 'selected' : ''}>已完成</option>
                  <option value="interrupted" ${state.nativeSessionFilterEndReason === 'interrupted' ? 'selected' : ''}>中断</option>
                  <option value="error_cascade" ${state.nativeSessionFilterEndReason === 'error_cascade' ? 'selected' : ''}>连续报错</option>
                  <option value="abandoned" ${state.nativeSessionFilterEndReason === 'abandoned' ? 'selected' : ''}>搁置</option>
                </select>
              </div>
            </div>

            <div class="scroller" style="flex:1;">
              ${filtered.map((s) => `
                <button type="button" class="session-row ${active && active.id === s.id ? 'is-active' : ''}" data-action="select-native-session" data-session-id="${esc(s.id)}">
                  <div class="flex-between">
                    <span class="secondary" style="font-size:13px;font-weight:500;">${esc(s.sourceLabel)}</span>
                    <span class="muted mono" style="font-size:13px;">${esc(s.updatedAt)}</span>
                  </div>
                  <div style="font-size:14px;font-weight:500;color:var(--text-primary);line-height:1.45;">${esc(s.title)}</div>
                  <div class="muted mono" style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(s.cwd)}</div>
                  <div class="flex-between" style="margin-top:2px;">
                    <span class="flex-row" style="gap:5px;font-size:13px;color:var(--text-secondary);">
                      <span class="status-dot ${statusDotClass(s.endReason)}"></span>
                      <span>${esc(s.endReasonLabel)}</span>
                    </span>
                    <span class="muted mono" style="font-size:13px;">${s.turnCount} 轮</span>
                  </div>
                </button>
              `).join('')}
            </div>
          </div>

          <div class="detail-column">
            ${detailHtml}
          </div>
        </div>
      </div>
    `;
  }

  /* ==========================================================================
     Full-Stage Settings & Governance View (Scenarios / Assets / Roster / Engines)
     ========================================================================== */
  function renderSettingsView(state) {
    const container = document.getElementById('view-settings');
    const sec = state.settingsSection || 'scenarios';

    if (sec === 'scenarios') {
      container.innerHTML = `
        <div class="full-view">
          <div class="view-header">
            <div>
              <h2>业务场景动态装配</h2>
              <div class="view-subtitle">按任务场景无污染叠加专属记忆、白名单 MCP 与角色临时技能，不污染全局配置</div>
            </div>
            <div class="flex-row">
              <button type="button" class="btn btn--primary" data-action="open-new-scenario">${icon('plus')} 新建业务场景</button>
            </div>
          </div>
          <div class="scroller" style="flex:1;">
            ${renderScenariosTab(state)}
          </div>
        </div>
      `;
      return;
    }

    if (sec === 'assets') {
      const tabs = [
        { id: 'skills', label: `技能库 (${state.skills.length})`, iconName: 'book' },
        { id: 'mcp', label: `MCP 服务与 Hub (${state.mcpServers.length})`, iconName: 'server' },
        { id: 'memory', label: `记忆与规则 (${state.memoryBlocks.length})`, iconName: 'doc' }
      ];
      const activeTab = ['skills', 'mcp', 'memory'].includes(state.activeAssetTab) ? state.activeAssetTab : 'skills';
      const tabBody = activeTab === 'skills'
        ? renderSkillsTab(state)
        : activeTab === 'mcp'
          ? renderMcpTab(state)
          : renderMemoryTab(state);

      container.innerHTML = `
        <div class="full-view">
          <div class="view-header">
            <div>
              <h2>资产同步中心</h2>
              <div class="view-subtitle">本地单一真源 ~/.agent-delegate/library/ · 保留注释 AST 双向无损同步 · 支持 30 份快照回滚</div>
            </div>
            <div class="flex-row">
              <button type="button" class="btn" popovertarget="pop-backups">${icon('backup')} 备份回滚 (${state.backups.length}/30)</button>
            </div>
          </div>
          <div class="subtabs" role="tablist" aria-label="资产类别">
            ${tabs.map((t) => `
              <button type="button" class="subtab" role="tab" aria-selected="${activeTab === t.id ? 'true' : 'false'}" data-action="set-asset-tab" data-tab="${t.id}">
                ${icon(t.iconName)}
                <span>${t.label}</span>
              </button>
            `).join('')}
          </div>
          <div class="scroller" style="flex:1;">
            ${tabBody}
          </div>
        </div>
      `;
      return;
    }

    if (sec === 'roster') {
      container.innerHTML = renderRosterSection(state);
      return;
    }

    container.innerHTML = renderEnginesSection(state);
  }

  function renderScenariosTab(state) {
    const sc = state.scenarios.find((s) => s.id === state.selectedScenarioId) || state.scenarios[0];
    return `
      <div class="split-view" style="min-height:100%;">
        <div class="list-column" style="width:310px;">
          <div style="padding:12px 14px;border-bottom:1px solid var(--border-hairline);font-size:13px;color:var(--text-secondary);">
            运行时沙箱叠加层：仅在场景激活时注入专属记忆、白名单 MCP 与角色技能，避免把低频工具塞进全局配置。
          </div>
          ${state.scenarios.map((s) => `
            <button type="button" class="session-row ${sc.id === s.id ? 'is-active' : ''}" data-action="select-scenario-edit" data-scenario-id="${esc(s.id)}">
              <div class="flex-between">
                <strong style="font-size:14px;">${esc(s.name)}</strong>
                <span class="muted" style="font-size:13px;">${esc(s.badge)}</span>
              </div>
              <div class="secondary" style="font-size:13px;line-height:1.45;">${esc(s.description)}</div>
              <div class="muted mono" style="font-size:13px;">${s.memoryBlockIds.length} 记忆 · ${s.mcpMounts.length} MCP · ${s.roleSkillGrants.length} 技能</div>
            </button>
          `).join('')}
        </div>

        <div class="detail-column scroller">
          <div class="studio-content">
            <div class="flex-between" style="flex-wrap:wrap;gap:12px;">
              <div>
                <h2 style="margin:0;font-size:16px;font-weight:600;letter-spacing:-0.02em;">${esc(sc.name)}</h2>
                <div class="secondary" style="font-size:14px;margin-top:4px;max-width:65ch;">${esc(sc.description)}</div>
              </div>
              <button type="button" class="btn btn--primary" data-action="activate-scenario-now" data-scenario-id="${esc(sc.id)}">
                ${icon('check')} 在当前对话激活
              </button>
            </div>

            <!-- Flat Hairline Sections (Zero Nested Boxes & Zero Decorative Numbers!) -->
            <section class="studio-section">
              <div class="studio-section-head">
                <h3>场景追加记忆</h3>
                <span class="muted mono" style="font-size:13px;">已选 ${sc.memoryBlockIds.length} 块 · 仅沙箱叠加</span>
              </div>
              <div>
                ${state.memoryBlocks.filter((m) => m.scope === 'scenario').map((m) => {
                  const checked = sc.memoryBlockIds.includes(m.id);
                  return `
                    <label class="check-row">
                      <span class="flex-row" style="gap:10px;">
                        <input class="matrix-check" type="checkbox" ${checked ? 'checked' : ''} data-action="toggle-scenario-memory" data-scenario-id="${esc(sc.id)}" data-memory-id="${esc(m.id)}">
                        <span>
                          <div style="font-weight:500;font-size:14px;">${esc(m.title)}</div>
                          <div class="muted mono" style="font-size:13px;">${esc(m.path)} · ${(m.bytes / 1024).toFixed(1)} KiB · ${m.lines} 行</div>
                        </span>
                      </span>
                      <span class="${checked ? 'accent-text' : 'muted'}" style="font-size:13px;font-weight:${checked ? '500' : '400'};">${checked ? '已挂载' : '未启用'}</span>
                    </label>
                  `;
                }).join('')}
              </div>
            </section>

            <section class="studio-section">
              <div class="studio-section-head">
                <h3>按需挂载 MCP 与工具白名单</h3>
                <span class="muted mono" style="font-size:13px;">已挂载 ${sc.mcpMounts.length} 个服务</span>
              </div>
              <div>
                ${state.mcpServers.map((mcp) => {
                  const mount = sc.mcpMounts.find((x) => x.mcpId === mcp.id);
                  return `
                    <label class="check-row">
                      <span class="flex-row" style="gap:10px;">
                        <input class="matrix-check" type="checkbox" ${mount ? 'checked' : ''} data-action="toggle-scenario-mcp" data-scenario-id="${esc(sc.id)}" data-mcp-id="${esc(mcp.id)}">
                        <span>
                          <div class="flex-row">
                            <strong class="mono" style="font-size:13px;">${esc(mcp.name)}</strong>
                            <span class="muted mono" style="font-size:13px;">${esc(mcp.transport)} · 共 ${mcp.toolsCount} 工具</span>
                          </div>
                          <div class="${mount ? 'secondary mono' : 'muted'}" style="font-size:13px;">
                            ${mount ? `允许暴露白名单：${esc(mount.enabledTools.join(', '))}` : '未勾选，不计入本场景上下文'}
                          </div>
                        </span>
                      </span>
                      <span class="${mount ? 'accent-text' : 'muted'}" style="font-size:13px;font-weight:${mount ? '500' : '400'};">${mount ? '按需挂载' : '未挂载'}</span>
                    </label>
                  `;
                }).join('')}
              </div>
            </section>

            <section class="studio-section">
              <div class="studio-section-head">
                <h3>角色动态新增技能</h3>
                <span class="muted mono" style="font-size:13px;">${sc.roleSkillGrants.length} 条授予规则 · 可验证后固化</span>
              </div>
              <table class="data-table">
                <thead>
                  <tr>
                    <th>目标角色</th>
                    <th>技能名称</th>
                    <th>生命周期</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${sc.roleSkillGrants.map((g) => {
                    const r = g.roleId === 'ALL' ? { monogram: 'AL', name: '全体参战角色', canDelegate: true } : getRole(state, g.roleId);
                    const sk = state.skills.find((x) => x.id === g.skillId) || { name: g.skillId };
                    return `
                      <tr>
                        <td><span class="flex-row">${monogram(r.monogram, r.canDelegate, 'sm')} <span>${esc(r.name)}</span></span></td>
                        <td class="mono" style="font-size:13px;">${esc(sk.name)}</td>
                        <td class="secondary">${g.mode === 'promote_persistent' ? '已固化为永久技能' : '单次沙箱热挂载'}</td>
                        <td>
                          ${g.roleId !== 'ALL' && g.mode !== 'promote_persistent'
                            ? `<button type="button" class="btn btn--sm" data-action="promote-skill" data-role-id="${esc(g.roleId)}" data-skill-id="${esc(g.skillId)}">固化为永久技能</button>`
                            : `<span class="muted">已生效</span>`}
                        </td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </section>

            <section class="studio-section">
              <div class="studio-section-head">
                <h3>四大本地引擎零仓库污染注入预览</h3>
                <span class="muted mono" style="font-size:13px;">ScenarioAssembler</span>
              </div>
              <pre class="code-block">claude-code → --append-system-prompt-file &lt;sandbox&gt;/scenario-prompt.md --system-prompt-snapshot off --mcp-config &lt;sandbox&gt;/merged-mcp.json
codex       → CODEX_HOME=&lt;sandbox&gt;/codex-home (AGENTS.override.md + @decimalturn/toml-patch config.toml + skills/ symlink)
opencode    → &lt;sandbox&gt;/opencode.runtime.jsonc (instructions[] + mcp.servers + permissions allowlist + .git/info/exclude)
pi          → --append-system-prompt &lt;sandbox&gt;/scenario-append.md + PI_CODING_AGENT_DIR=&lt;sandbox&gt;/pi-agent/skills/</pre>
            </section>
          </div>
        </div>
      </div>
    `;
  }

  function renderSkillsTab(state) {
    const agentCols = [
      { id: 'claude', label: 'Claude' },
      { id: 'codex', label: 'Codex' },
      { id: 'opencode', label: 'OpenCode' },
      { id: 'pi', label: 'Pi' },
      { id: 'cursor', label: 'Cursor' },
      { id: 'antigravity', label: 'Antigravity' }
    ];

    return `
      <div class="studio-content">
        <section class="studio-section">
          <div class="studio-section-head" style="flex-wrap:wrap;">
            <div>
              <h3>跨 6 类本地 Agent 技能分发矩阵</h3>
              <div class="secondary" style="font-size:13px;margin-top:2px;">新增技能按各工具的「默认接收开关」精确分发，撤回同步仅擦除受管映射</div>
            </div>
            <button type="button" class="btn btn--sm" data-action="scan-local-skills">${icon('refresh')} 扫描导入本机技能</button>
          </div>

          <div class="flex-row" style="flex-wrap:wrap;gap:16px;padding:10px 0;border-bottom:1px solid var(--border-hairline);font-size:13px;">
            <span class="muted">默认接收新资产：</span>
            ${agentCols.map((c) => `
              <label class="flex-row" style="gap:6px;cursor:pointer;">
                <input class="matrix-check" type="checkbox" ${state.agentDefaultAutoReceive[c.id] ? 'checked' : ''} data-action="toggle-default-receive" data-agent="${c.id}">
                <span>${c.label}</span>
              </label>
            `).join('')}
          </div>

          <table class="data-table">
            <thead>
              <tr>
                <th>技能名称与用途</th>
                <th>投射方式</th>
                ${agentCols.map((c) => `<th style="text-align:center;">${c.label}</th>`).join('')}
              </tr>
            </thead>
            <tbody>
              ${state.skills.map((sk) => `
                <tr>
                  <td>
                    <div class="flex-row">
                      <strong class="mono" style="font-size:13px;">${esc(sk.name)}</strong>
                      ${sk.hasClaudeSpecific ? '<span class="muted" style="font-size:13px;">· 自动清洗专有字段</span>' : ''}
                    </div>
                    <div class="secondary" style="font-size:13px;">${esc(sk.description)}</div>
                  </td>
                  <td class="muted mono" style="font-size:13px;">${sk.syncMode === 'symlink' ? 'Symlink / Junction' : 'Bidirectional Copy'}</td>
                  ${agentCols.map((c) => `
                    <td style="text-align:center;">
                      <input class="matrix-check" type="checkbox" ${sk.targets[c.id] ? 'checked' : ''} data-action="toggle-skill-target" data-skill-id="${esc(sk.id)}" data-agent="${c.id}" aria-label="${esc(sk.name)} 同步至 ${c.label}">
                    </td>
                  `).join('')}
                </tr>
              `).join('')}
            </tbody>
          </table>
        </section>
      </div>
    `;
  }

  function renderMcpTab(state) {
    const selected = state.mcpServers.find((m) => m.id === state.selectedMcpId) || state.mcpServers[0];
    const runningHub = state.mcpServers.filter((m) => m.hubRunning).length;

    let dialectCode = '';
    if (state.mcpDialectTab === 'codex') {
      dialectCode = `# ~/.codex/config.toml (via @decimalturn/toml-patch · 保留原有注释与段落顺序)\n[mcp_servers.${selected.name}]\n${selected.transport === 'http'
        ? `url = "${selected.url}"\nbearer_token_env_var = "${selected.bearerEnvVar || 'API_KEY'}" # 零明文密钥`
        : `command = "${selected.command}"\nargs = ${JSON.stringify(selected.args)}\nenv_vars = ${JSON.stringify(selected.envKeys)} # 必须下划线表名`}`;
    } else if (state.mcpDialectTab === 'opencode') {
      dialectCode = `// ~/.config/opencode/opencode.jsonc (via jsonc-parser modify/applyEdits · 原样保留注释)\n{\n  "mcp": {\n    "servers": {\n      "${selected.name}": {\n        "type": "${selected.transport === 'http' ? 'remote' : 'local'}",\n        ${selected.transport === 'http'
          ? `"url": "${selected.url}",\n        "headers": { "Authorization": "Bearer {env:${selected.bearerEnvVar || 'API_KEY'}}" }`
          : `"command": ${JSON.stringify([selected.command, ...selected.args])},\n        "environment": { ${selected.envKeys.map((k) => `"${k}": "{env:${k}}"`).join(', ')} }`}\n      }\n    }\n  }\n}`;
    } else {
      dialectCode = `// ~/.claude.json · ~/.cursor/mcp.json · ~/.pi/agent/mcp.json\n{\n  "mcpServers": {\n    "${selected.name}": {\n      ${selected.transport === 'http'
        ? `"type": "http",\n      "url": "${selected.url}",\n      "headers": { "Authorization": "Bearer \${env:${selected.bearerEnvVar || 'API_KEY'}}" }`
        : `"command": "${selected.command}",\n      "args": ${JSON.stringify(selected.args)},\n      "env": { ${selected.envKeys.map((k) => `"${k}": "\${env:${k}}"`).join(', ')} }`}\n    }\n  }\n}`;
    }

    return `
      <div class="studio-content">
        <section class="studio-section">
          <div class="studio-section-head" style="flex-wrap:wrap;">
            <div>
              <h3>Delegate MCP Hub 单例进程池</h3>
              <div class="secondary" style="font-size:13px;margin-top:2px;">
                无状态 stdio MCP 共享单一常驻实例（空闲 10 分钟自动回收），工具定义按需检索暴露，未计入初始上下文。
              </div>
            </div>
            <div class="flex-row">
              <span class="muted mono" style="font-size:13px;">当前活跃 ${runningHub} 个 · /api/v1/mcp/hub?tools=on-demand</span>
              <button type="button" class="btn ${state.mcpHubEnabled ? 'btn--primary' : ''} btn--sm" data-action="toggle-mcp-hub">
                ${state.mcpHubEnabled ? '已启用（点击停用）' : '启用 Hub 路由'}
              </button>
            </div>
          </div>
        </section>

        <section class="studio-section">
          <div class="studio-section-head">
            <h3>已注册 MCP 服务（点击行切换下方多方言补丁预览）</h3>
            <span class="muted" style="font-size:13px;">真实密钥仅驻留系统环境变量或钥匙串</span>
          </div>
          <table class="data-table">
            <thead>
              <tr>
                <th>服务名</th>
                <th>传输与隔离策略</th>
                <th>环境变量引用</th>
                <th>运行状态</th>
                <th>工具数</th>
              </tr>
            </thead>
            <tbody>
              ${state.mcpServers.map((m) => `
                <tr style="cursor:pointer;${selected.id === m.id ? 'background:var(--accent-soft);' : ''}" data-action="select-mcp" data-mcp-id="${esc(m.id)}">
                  <td class="mono" style="font-weight:600;font-size:13px;">${esc(m.name)}</td>
                  <td class="mono secondary" style="font-size:13px;">${esc(m.transport)} · ${esc(m.statefulness)}</td>
                  <td class="mono muted" style="font-size:13px;">${m.envKeys.length ? esc(m.envKeys.join(', ')) : '无需密钥'}</td>
                  <td>
                    <span class="flex-row" style="gap:6px;">
                      <span class="status-dot ${m.hubRunning ? 'status-dot--ok' : 'status-dot--muted'}"></span>
                      <span>${esc(m.idleStatus)}</span>
                    </span>
                  </td>
                  <td class="mono" style="font-size:13px;">${m.toolsCount}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </section>

        <section class="studio-section">
          <div class="studio-section-head" style="flex-wrap:wrap;">
            <h3>保留注释 AST 转译预览 · <span class="mono">${esc(selected.name)}</span></h3>
            <div class="segmented">
              <button type="button" class="segmented-btn" data-action="set-mcp-dialect" data-dialect="codex" aria-pressed="${state.mcpDialectTab === 'codex' ? 'true' : 'false'}">Codex TOML</button>
              <button type="button" class="segmented-btn" data-action="set-mcp-dialect" data-dialect="opencode" aria-pressed="${state.mcpDialectTab === 'opencode' ? 'true' : 'false'}">OpenCode JSONC</button>
              <button type="button" class="segmented-btn" data-action="set-mcp-dialect" data-dialect="claude" aria-pressed="${state.mcpDialectTab === 'claude' ? 'true' : 'false'}">Claude / Cursor / Pi</button>
            </div>
          </div>
          <pre class="code-block">${esc(dialectCode)}</pre>
        </section>
      </div>
    `;
  }

  function renderMemoryTab(state) {
    const totalBytes = state.memoryBlocks.reduce((a, m) => a + m.bytes, 0);
    const codexPct = Math.min(100, Math.round((totalBytes / 32768) * 100));

    return `
      <div class="studio-content">
        <section class="studio-section">
          <div class="studio-section-head">
            <h3>跨端指令体积护栏（按当前实际落盘字节计算）</h3>
            <span class="accent-text" style="font-size:13px;font-weight:500;">@AGENTS.md 防屏蔽桥接已启用</span>
          </div>
          <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px;padding-top:4px;">
            <div class="stack-sm">
              <div class="flex-between" style="font-size:13px;">
                <span>Codex 32 KiB 上限</span>
                <span class="mono" style="font-size:13px;">${(totalBytes / 1024).toFixed(1)} / 32.0 KiB</span>
              </div>
              <div class="meter-bar"><div class="meter-fill ${codexPct > 80 ? 'meter-fill--warn' : ''}" style="width:${codexPct}%"></div></div>
            </div>
            <div class="stack-sm">
              <div class="flex-between" style="font-size:13px;">
                <span>Claude 单文件建议</span>
                <span class="mono" style="font-size:13px;">118 / 200 行</span>
              </div>
              <div class="meter-bar"><div class="meter-fill" style="width:59%"></div></div>
            </div>
            <div class="stack-sm">
              <div class="flex-between" style="font-size:13px;">
                <span>Cursor 规则同步</span>
                <span class="mono" style="font-size:13px;">.mdc ↔ .md 已镜像</span>
              </div>
              <div class="meter-bar"><div class="meter-fill" style="width:24%"></div></div>
            </div>
          </div>
        </section>

        ${state.memoryBlocks.map((m) => `
          <section class="studio-section">
            <div class="studio-section-head" style="flex-wrap:wrap;">
              <div class="flex-row" style="flex-wrap:wrap;">
                <span class="status-dot ${statusDotClass(m.syncStatus)}"></span>
                <h3>${esc(m.title)}</h3>
                <span class="muted mono" style="font-size:13px;">${(m.bytes / 1024).toFixed(1)} KiB · ${m.lines} 行</span>
                ${m.claudeBridgeInjected ? '<span class="alert-pill alert-pill--accent">@AGENTS.md 已护卫</span>' : ''}
              </div>
              <div class="flex-row">
                ${m.syncStatus === 'external_modified' ? `
                  <span class="alert-pill alert-pill--warn">外部已修改 (${esc(m.externalSource)})</span>
                  <button type="button" class="btn btn--primary btn--sm" data-action="absorb-memory" data-memory-id="${esc(m.id)}">反向吸纳回中央库</button>
                ` : m.syncStatus === 'conflict' ? `
                  <span class="alert-pill alert-pill--err">双侧修改冲突</span>
                  <button type="button" class="btn btn--primary btn--sm" data-action="open-conflict-merge" data-memory-id="${esc(m.id)}">可视化合并冲突</button>
                ` : `<span class="muted mono" style="font-size:13px;">SHA-256 一致</span>`}
              </div>
            </div>
            <div class="muted mono" style="font-size:13px;">${esc(m.path)}</div>
            <pre class="code-block">${esc(m.content)}</pre>
            ${m.externalDiffPreview && m.syncStatus !== 'clean' ? `
              <div class="rebuttal-quote mono" style="font-size:13px;border-left-color:var(--dot-warn);">
                外部变更：${esc(m.externalDiffPreview)}
              </div>
            ` : ''}
          </section>
        `).join('')}
      </div>
    `;
  }

  /* ==========================================================================
     Settings -> Engines Diagnostics & Settings -> Roster Workshop
     ========================================================================== */
  function renderEnginesSection(state) {
    const execRuntimes = state.cliRuntimes.filter((r) => r.executable);
    const indexRuntimes = state.cliRuntimes.filter((r) => !r.executable);
    const runningCount = state.channels.reduce((acc, c) => {
      if (!c.delegation) return acc;
      return acc + c.delegation.subtasks.filter((s) => s.status === 'running').length;
    }, 0) + (state.isRunning ? 1 : 0);

    return `
      <div class="full-view">
        <div class="view-header">
          <div>
            <h2>本地引擎体检与连接状态</h2>
            <div class="view-subtitle">复用本机已有订阅（BYOS/BYOK），自动探测四大双向执行驱动与两类只读会话索引工具</div>
          </div>
          <div class="flex-row">
            <button type="button" class="btn" data-action="doctor-refresh">${icon('refresh')} 重新扫描本地环境</button>
          </div>
        </div>

        <div class="scroller" style="flex:1;">
          <div class="studio-content">
            <section class="studio-section">
              <div class="studio-section-head">
                <h3>运行态总览</h3>
                <span class="muted mono" style="font-size:13px;">活跃子进程 ${runningCount} / 6 · Codex 实时窗口：待连接 Daemon</span>
              </div>
            </section>

            <section class="studio-section">
              <div class="studio-section-head">
                <h3>本地 CLI 引擎与模型探测</h3>
                <span class="muted mono" style="font-size:13px;">4 双向执行驱动 · 2 只读索引与同步集成</span>
              </div>

              <div class="runtime-layout">
                <div class="runtime-primary-grid">
                  ${execRuntimes.map((rt) => `
                    <div class="runtime-cell">
                      <div class="flex-between">
                        <strong style="font-size:15px;">${esc(rt.name)}</strong>
                        <span class="flex-row mono" style="gap:5px;font-size:13px;color:var(--text-secondary);">
                          <span class="status-dot ${rt.authenticated ? 'status-dot--ok' : 'status-dot--err'}"></span>
                          <span>${esc(rt.version)}</span>
                        </span>
                      </div>
                      <div class="secondary" style="font-size:14px;">${esc(rt.authLabel)}</div>
                      <div class="muted mono" style="font-size:13px;">${esc(rt.configPath)} · 已探测 ${rt.models.length} 模型</div>
                      <div class="muted" style="font-size:13px;margin-top:2px;">${esc(rt.quotaStatus)}</div>
                    </div>
                  `).join('')}
                </div>

                <div class="runtime-secondary-col">
                  ${indexRuntimes.map((rt) => {
                    const indexedCount = state.nativeSessions.filter((s) => s.source === rt.id).length;
                    return `
                      <div class="runtime-secondary-item">
                        <div class="flex-between">
                          <strong style="font-size:15px;">${esc(rt.name)}</strong>
                          <span class="muted mono" style="font-size:13px;">${esc(rt.version)}</span>
                        </div>
                        <div class="secondary" style="font-size:14px;">${esc(rt.authLabel)}</div>
                        <div class="muted mono" style="font-size:13px;">当前样本已索引 ${indexedCount} 条 · ${esc(rt.configPath)}</div>
                      </div>
                    `;
                  }).join('')}
                </div>
              </div>
            </section>
          </div>
        </div>
      </div>
    `;
  }

  function renderRosterSection(state) {
    const selected = state.roster.find((r) => r.id === state.selectedRosterId) || state.roster[0];
    const selectedRuntime = state.cliRuntimes.find((rt) => rt.id === selected.adapter) || state.cliRuntimes[0];
    const execRuntimes = state.cliRuntimes.filter((r) => r.executable);

    return `
      <div class="full-view">
        <div class="view-header">
          <div>
            <h2>角色工坊</h2>
            <div class="view-subtitle">配置主控委派角色（canDelegate）与专项直连角色，绑定底层本地 CLI 驱动与明文备忘卡</div>
          </div>
          <div class="flex-row">
            <button type="button" class="btn btn--primary" data-action="open-new-roster">${icon('plus')} 新建常驻角色</button>
          </div>
        </div>

        <div class="split-view" style="flex:1;min-height:0;">
          <div class="list-column" style="width:300px;">
            <div class="scroller" style="flex:1;">
              ${state.roster.map((r) => `
                <button type="button" class="session-row ${selected.id === r.id ? 'is-active' : ''}" data-action="select-roster" data-role-id="${esc(r.id)}">
                  <div class="flex-between">
                    <span class="flex-row">
                      ${monogram(r.monogram, r.canDelegate)}
                      <strong style="font-size:14px;">${esc(r.name)}</strong>
                    </span>
                    <span class="${r.canDelegate ? 'accent-text' : 'muted'}" style="font-size:13px;">${r.canDelegate ? '主控委派' : '直连专项'}</span>
                  </div>
                  <div class="secondary" style="font-size:14px;">${esc(r.title)}</div>
                  <div class="muted mono" style="font-size:13px;">${esc(r.adapter)} · ${esc(r.model)}</div>
                </button>
              `).join('')}
            </div>
          </div>

          <div class="detail-column scroller" style="padding:20px 26px;">
            <div style="max-width:780px;">
              <div class="flex-between" style="margin-bottom:20px;flex-wrap:wrap;gap:10px;">
                <div class="flex-row" style="gap:10px;">
                  ${monogram(selected.monogram, selected.canDelegate)}
                  <div>
                    <h3 style="margin:0;font-size:17px;font-weight:600;">${esc(selected.name)}</h3>
                    <div class="secondary" style="font-size:14px;">${esc(selected.title)}</div>
                  </div>
                </div>
                <label class="flex-row" style="padding:7px 12px;border:1px solid var(--border-hairline);border-radius:var(--radius-sm);cursor:pointer;font-size:14px;">
                  <input class="matrix-check" type="checkbox" ${selected.canDelegate ? 'checked' : ''} data-action="toggle-roster-delegate" data-role-id="${esc(selected.id)}">
                  <span><strong>canDelegate</strong> 主控异构委派</span>
                </label>
              </div>

              <div class="form-grid">
                <div class="field">
                  <label for="roster-adapter">绑定本地 CLI 驱动</label>
                  <select id="roster-adapter" data-action="update-roster-field" data-role-id="${esc(selected.id)}" data-field="adapter">
                    ${execRuntimes.map((rt) => `
                      <option value="${esc(rt.id)}" ${selected.adapter === rt.id ? 'selected' : ''}>${esc(rt.name)} (${esc(rt.version)})</option>
                    `).join('')}
                  </select>
                </div>

                <div class="field">
                  <label for="roster-model">默认模型（自动探测）</label>
                  <select id="roster-model" data-action="update-roster-field" data-role-id="${esc(selected.id)}" data-field="model">
                    ${selectedRuntime.models.map((m) => `<option value="${esc(m)}" ${selected.model === m ? 'selected' : ''}>${esc(m)}</option>`).join('')}
                  </select>
                </div>

                <div class="field">
                  <label for="roster-effort">默认推理强度</label>
                  <select id="roster-effort" data-action="update-roster-field" data-role-id="${esc(selected.id)}" data-field="effort">
                    ${selectedRuntime.efforts.map((e) => `<option value="${esc(e)}" ${selected.effort === e ? 'selected' : ''}>${esc(e)}</option>`).join('')}
                  </select>
                </div>

                <div class="field">
                  <label for="roster-trust">默认沙箱信任档位</label>
                  <select id="roster-trust" data-action="update-roster-field" data-role-id="${esc(selected.id)}" data-field="trustMode">
                    <option value="strict" ${selected.trustMode === 'strict' ? 'selected' : ''}>strict · 严格审批</option>
                    <option value="sandbox_smart" ${selected.trustMode === 'sandbox_smart' ? 'selected' : ''}>sandbox_smart · 智能放行（推荐）</option>
                    <option value="full_trust" ${selected.trustMode === 'full_trust' ? 'selected' : ''}>full_trust · 沙箱内直通</option>
                  </select>
                </div>
              </div>

              <div class="field" style="margin-top:18px;">
                <label>已固化永久技能</label>
                <div class="meta-line mono" style="font-size:13px;flex-wrap:wrap;">
                  ${selected.boundSkills.map((skId) => {
                    const sk = state.skills.find((x) => x.id === skId);
                    return `<span style="color:var(--text-primary);">${esc(sk ? sk.name : skId)}</span>`;
                  }).join('<span class="muted">·</span>')}
                  <span class="muted">（业务场景临时挂载的技能可从回执一键固化）</span>
                </div>
              </div>

              <div class="field" style="margin-top:18px;">
                <label for="roster-memo">角色明文备忘卡（memories/agents/${esc(selected.id)}.md · 可见可改）</label>
                <textarea id="roster-memo" data-action="update-roster-memo" data-role-id="${esc(selected.id)}">${esc(selected.memo)}</textarea>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  global.ViewsRenderer = {
    renderSessionsView,
    renderSettingsView
  };
})(window);
