import type {
  AgentDomain,
  IsolationMode,
  ReasoningEffort,
  ScenarioMcpMount,
  ScenarioProfile,
  ScenarioRoleSkillGrant,
} from '@agent-delegate/shared';
import {
  ArrowUpRight,
  Check,
  Layers,
  Plus,
  Save,
  Shield,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import { ApiClientError } from '../../lib/api-client.js';
import { useAppStore } from '../../stores/app-store.js';
import { useAssetScenarioStore } from '../../stores/asset-scenario-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { Badge, Button } from '../ui/index.js';

export function ScenariosView(): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const scenarios = useAppStore((s) => s.scenarios);
  const selectedScenarioId = useAppStore((s) => s.selectedScenarioId);
  const skills = useAppStore((s) => s.skills);
  const rosterAgents = useAppStore((s) => s.rosterAgents);

  const selectScenario = useAppStore((s) => s.selectScenario);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const initPresets = useAppStore((s) => s.initPresets);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const memoryBlocks = useAssetScenarioStore((s) => s.memoryBlocks);
  const mcpServers = useAssetScenarioStore((s) => s.mcpServers);
  const mutating = useAssetScenarioStore((s) => s.mutating);
  const loadMemoryAssets = useAssetScenarioStore((s) => s.loadMemoryAssets);
  const loadMcpAssets = useAssetScenarioStore((s) => s.loadMcpAssets);
  const createScenario = useAssetScenarioStore((s) => s.createScenario);
  const updateScenario = useAssetScenarioStore((s) => s.updateScenario);
  const deleteScenario = useAssetScenarioStore((s) => s.deleteScenario);
  const promoteSkillToRole = useAssetScenarioStore((s) => s.promoteSkillToRole);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const updateChannel = useChatStore((s) => s.updateChannel);

  const activeChannel = useMemo(() => {
    if (selectedChannelId === null) {
      return null;
    }
    for (const list of Object.values(channelsByWorkspace)) {
      const found = list.find((c) => c.id === selectedChannelId);
      if (found !== undefined) {
        return found;
      }
    }
    return null;
  }, [channelsByWorkspace, selectedChannelId]);

  const effectiveActiveScenarioId =
    activeChannel !== null ? activeChannel.activeScenarioId : selectedScenarioId;

  const [inspectScenarioId, setInspectScenarioId] = useState<string | null>(null);
  const [creatingNew, setCreatingNew] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // Editable draft state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [preferredDomain, setPreferredDomain] = useState<AgentDomain | ''>('engineering');
  const [defaultRoleId, setDefaultRoleId] = useState('');
  const [isolationMode, setIsolationMode] = useState<IsolationMode>('worktree');
  const [modelOverride, setModelOverride] = useState('');
  const [effortOverride, setEffortOverride] = useState<ReasoningEffort | ''>('');
  const [autoApprovePlans, setAutoApprovePlans] = useState(false);
  const [memoryBlockIds, setMemoryBlockIds] = useState<readonly string[]>([]);
  const [mcpMounts, setMcpMounts] = useState<readonly ScenarioMcpMount[]>([]);
  const [roleSkillGrants, setRoleSkillGrants] = useState<readonly ScenarioRoleSkillGrant[]>([]);

  // New skill grant builder row
  const [newGrantRoleId, setNewGrantRoleId] = useState<string>('ALL');
  const [newGrantSkillId, setNewGrantSkillId] = useState<string>('');

  useEffect(() => {
    if (authStatus !== 'authenticated') {
      return;
    }
    if (memoryBlocks.length === 0) {
      void loadMemoryAssets().catch(() => undefined);
    }
    if (mcpServers.length === 0) {
      void loadMcpAssets().catch(() => undefined);
    }
  }, [authStatus, memoryBlocks.length, mcpServers.length, loadMemoryAssets, loadMcpAssets]);

  const activeScenarioPreview: ScenarioProfile | null = useMemo(() => {
    if (creatingNew) {
      return null;
    }
    return (
      scenarios.find((s) => s.id === (inspectScenarioId ?? effectiveActiveScenarioId)) ??
      scenarios[0] ??
      null
    );
  }, [creatingNew, scenarios, inspectScenarioId, effectiveActiveScenarioId]);

  useEffect(() => {
    if (creatingNew) {
      return;
    }
    if (activeScenarioPreview === null) {
      return;
    }
    setName(activeScenarioPreview.name);
    setDescription(activeScenarioPreview.description);
    setPreferredDomain(activeScenarioPreview.preferredDomain ?? '');
    setDefaultRoleId(activeScenarioPreview.defaultRoleId ?? '');
    setIsolationMode(activeScenarioPreview.isolationMode);
    setModelOverride(activeScenarioPreview.modelOverride ?? '');
    setEffortOverride(activeScenarioPreview.effortOverride ?? '');
    setAutoApprovePlans(activeScenarioPreview.autoApprovePlans);
    setMemoryBlockIds([...activeScenarioPreview.memoryBlockIds]);
    setMcpMounts(activeScenarioPreview.mcpMounts.map((m) => ({ ...m })));
    setRoleSkillGrants(
      activeScenarioPreview.roleSkillGrants.map((g) => ({
        roleId: g.roleId,
        skillIds: [...g.skillIds],
      })),
    );
    setConfirmDeleteId(null);
    setFormError(null);
  }, [activeScenarioPreview, creatingNew]);

  function startCreateScenario(): void {
    setCreatingNew(true);
    setInspectScenarioId(null);
    setName('');
    setDescription('');
    setPreferredDomain('engineering');
    setDefaultRoleId(rosterAgents[0]?.id ?? '');
    setIsolationMode('worktree');
    setModelOverride('');
    setEffortOverride('');
    setAutoApprovePlans(false);
    setMemoryBlockIds([]);
    setMcpMounts([]);
    setRoleSkillGrants([]);
    setConfirmDeleteId(null);
    setFormError(null);
  }

  function toggleMemoryBlock(blockId: string): void {
    setMemoryBlockIds((prev) =>
      prev.includes(blockId) ? prev.filter((id) => id !== blockId) : [...prev, blockId],
    );
  }

  function toggleMcpServer(serverId: string, serverName: string): void {
    setMcpMounts((prev) => {
      if (prev.some((m) => m.mcpServerId === serverId)) {
        return prev.filter((m) => m.mcpServerId !== serverId);
      }
      return [
        ...prev,
        {
          mcpServerId: serverId,
          name: serverName,
          enabledTools: [],
          allowedToolsMode: 'all',
        },
      ];
    });
  }

  function updateMcpMountTools(
    serverId: string,
    mode: 'all' | 'allowlist',
    toolsText?: string,
  ): void {
    setMcpMounts((prev) =>
      prev.map((m) => {
        if (m.mcpServerId !== serverId) {
          return m;
        }
        const nextTools =
          toolsText !== undefined
            ? toolsText
                .split(',')
                .map((t) => t.trim())
                .filter((t) => t.length > 0)
            : m.enabledTools;
        return {
          ...m,
          allowedToolsMode: mode,
          enabledTools: mode === 'all' ? [] : nextTools,
        };
      }),
    );
  }

  function handleAddSkillGrant(): void {
    const targetSkillId = newGrantSkillId || skills[0]?.id || '';
    if (targetSkillId.length === 0) {
      return;
    }
    setRoleSkillGrants((prev) => {
      const idx = prev.findIndex((g) => g.roleId === newGrantRoleId);
      if (idx === -1) {
        return [...prev, { roleId: newGrantRoleId, skillIds: [targetSkillId] }];
      }
      const existing = prev[idx]!;
      if (existing.skillIds.includes(targetSkillId)) {
        return prev;
      }
      return prev.map((g, i) =>
        i === idx ? { ...g, skillIds: [...g.skillIds, targetSkillId] } : g,
      );
    });
  }

  function handleRemoveGrantSkill(roleId: string, skillId: string): void {
    setRoleSkillGrants((prev) =>
      prev
        .map((g) =>
          g.roleId === roleId
            ? { ...g, skillIds: g.skillIds.filter((id) => id !== skillId) }
            : g,
        )
        .filter((g) => g.skillIds.length > 0),
    );
  }

  async function handleSaveScenario(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFormError(null);
    const cleanName = name.trim();
    if (cleanName.length === 0) {
      setFormError('场景名称不能为空。');
      return;
    }

    const payload = {
      name: cleanName,
      description: description.trim(),
      preferredDomain: preferredDomain === '' ? null : preferredDomain,
      defaultRoleId: defaultRoleId.trim().length > 0 ? defaultRoleId.trim() : null,
      memoryBlockIds: [...memoryBlockIds],
      mcpMounts: mcpMounts.map((m) => ({
        mcpServerId: m.mcpServerId,
        name: m.name,
        enabledTools: [...m.enabledTools],
        ...(m.allowedToolsMode !== undefined ? { allowedToolsMode: m.allowedToolsMode } : {}),
      })),
      roleSkillGrants: roleSkillGrants.map((g) => ({
        roleId: g.roleId,
        skillIds: [...g.skillIds],
      })),
      isolationMode,
      modelOverride: modelOverride.trim().length > 0 ? modelOverride.trim() : null,
      effortOverride: effortOverride === '' ? null : effortOverride,
      autoApprovePlans,
    };

    try {
      if (creatingNew || activeScenarioPreview === null) {
        const created = await createScenario(payload);
        setCreatingNew(false);
        setInspectScenarioId(created.id);
        pushNotification('success', '业务场景已创建', `已创建「${created.name}」。`);
      } else {
        const updated = await updateScenario(activeScenarioPreview.id, payload);
        setInspectScenarioId(updated.id);
        pushNotification('success', '业务场景已保存', `已更新「${updated.name}」。`);
      }
    } catch (err) {
      setFormError(
        err instanceof ApiClientError || err instanceof Error
          ? err.message
          : '保存业务场景失败。',
      );
    }
  }

  async function handleDeleteScenario(id: string): Promise<void> {
    setFormError(null);
    try {
      await deleteScenario(id);
      setConfirmDeleteId(null);
      setInspectScenarioId(null);
      pushNotification('info', '业务场景已删除', '已移除自定义业务场景。');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '删除业务场景失败。');
    }
  }

  async function handlePromoteGrant(roleId: string, skillId: string): Promise<void> {
    if (activeScenarioPreview === null || roleId === 'ALL') {
      return;
    }
    try {
      await promoteSkillToRole(activeScenarioPreview.id, {
        roleId,
        skillId,
        alsoAddToScenario: true,
      });
      pushNotification('success', '已提升为角色长期技能', '该技能已写入角色永久技能配置。');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '提升技能失败。');
    }
  }

  return (
    <div className="full-view">
      <div className="view-header">
        <div className="min-w-0">
          <h2>业务场景动态装配</h2>
          <div className="view-subtitle">
            按任务场景无污染叠加专属记忆、白名单 MCP 与角色临时技能，不修改仓库原有配置
          </div>
        </div>
        <div className="row-wrap shrink-0">
          <Button
            size="sm"
            onClick={() => {
              void initPresets();
            }}
          >
            <Sparkles size={14} strokeWidth={1.5} />
            <span>刷新内置场景与角色</span>
          </Button>
          <Button size="sm" variant="primary" onClick={startCreateScenario}>
            <Plus size={14} strokeWidth={1.5} />
            <span>新建业务场景</span>
          </Button>
        </div>
      </div>

      <div className="split-view" style={{ minHeight: 0, flex: 1 }}>
        <div className="list-column">
          <div className="scroller" style={{ flex: 1 }}>
            {scenarios.length === 0 ? (
              <div className="muted text-base" style={{ padding: '24px 16px' }}>
                当前数据库暂无业务场景，可点击右上角「刷新内置场景与角色」或「新建业务场景」。
              </div>
            ) : (
              scenarios.map((sc) => {
                const isInspected = !creatingNew && activeScenarioPreview?.id === sc.id;
                const isActiveNow = effectiveActiveScenarioId === sc.id;
                return (
                  <button
                    key={sc.id}
                    type="button"
                    className={`session-row${isInspected ? ' is-active' : ''}`}
                    onClick={() => {
                      setCreatingNew(false);
                      setInspectScenarioId(sc.id);
                    }}
                  >
                    <div className="flex-between">
                      <strong className="text-base">{sc.name}</strong>
                      <span className="muted text-xs">
                        {sc.preferredDomain === 'office' ? '文档协同' : '研发交付'}
                      </span>
                    </div>
                    <div className="secondary text-xs">{sc.description}</div>
                    <div className="row-between">
                      <span className="muted mono text-xs">
                        {sc.isolationMode} · {sc.memoryBlockIds.length} 记忆 · {sc.mcpMounts.length}{' '}
                        MCP · {sc.roleSkillGrants.length} 技能规则
                      </span>
                      {isActiveNow ? <Badge variant="info">当前激活</Badge> : null}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="detail-column scroller">
          {!creatingNew && activeScenarioPreview === null ? (
            <div className="muted text-base" style={{ padding: '32px 24px' }}>
              从左侧选择一个业务场景查看详情，或点击「新建业务场景」。
            </div>
          ) : (
            <form
              className="studio-content"
              onSubmit={(e) => {
                void handleSaveScenario(e);
              }}
            >
              <div className="flex-between" style={{ flexWrap: 'wrap', gap: '12px' }}>
                <div className="min-w-0">
                  <div className="row-wrap">
                    <Layers size={14} strokeWidth={1.5} className="text-accent shrink-0" />
                    <h2 style={{ margin: 0, fontSize: '17px', fontWeight: 600 }}>
                      {creatingNew ? '新建业务场景' : activeScenarioPreview?.name}
                    </h2>
                    {!creatingNew && activeScenarioPreview?.isBuiltin ? (
                      <Badge>内置模板</Badge>
                    ) : null}
                  </div>
                  {!creatingNew && activeScenarioPreview ? (
                    <div className="secondary text-base" style={{ marginTop: '4px' }}>
                      {activeScenarioPreview.description}
                    </div>
                  ) : null}
                </div>

                <div className="row-wrap shrink-0">
                  {!creatingNew && activeScenarioPreview !== null ? (
                    <>
                      {effectiveActiveScenarioId === activeScenarioPreview.id ? (
                        <Button
                          size="sm"
                          onClick={() => {
                            selectScenario(null);
                            if (activeChannel !== null) {
                              void updateChannel(activeChannel.id, { activeScenarioId: null });
                            }
                            pushNotification('info', '已卸下业务场景', '当前对话已恢复默认基线。');
                          }}
                        >
                          卸下场景
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          onClick={() => {
                            selectScenario(activeScenarioPreview.id);
                            if (activeChannel !== null) {
                              void updateChannel(activeChannel.id, {
                                activeScenarioId: activeScenarioPreview.id,
                              });
                            }
                            setActiveView('workspaces');
                            pushNotification(
                              'success',
                              '已激活业务场景',
                              `已在工作区挂载「${activeScenarioPreview.name}」。`,
                            );
                          }}
                        >
                          <Check size={14} strokeWidth={1.5} />
                          <span>在当前对话激活</span>
                        </Button>
                      )}

                      {!activeScenarioPreview.isBuiltin ? (
                        confirmDeleteId === activeScenarioPreview.id ? (
                          <>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              取消
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              disabled={mutating}
                              onClick={() => {
                                void handleDeleteScenario(activeScenarioPreview.id);
                              }}
                            >
                              确认删除
                            </Button>
                          </>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={mutating}
                            onClick={() => setConfirmDeleteId(activeScenarioPreview.id)}
                          >
                            <Trash2 size={14} strokeWidth={1.5} />
                            <span>删除场景</span>
                          </Button>
                        )
                      ) : null}
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setCreatingNew(false);
                      }}
                    >
                      取消新建
                    </Button>
                  )}

                  <Button type="submit" size="sm" variant="primary" loading={mutating}>
                    <Save size={14} strokeWidth={1.5} />
                    <span>{creatingNew ? '创建业务场景' : '保存场景配置'}</span>
                  </Button>
                </div>
              </div>

              {formError !== null ? (
                <div role="alert" className="form-error">
                  {formError}
                </div>
              ) : null}

              <section className="studio-section">
                <div className="studio-section-head">
                  <h3>基础装配与工作区隔离配置</h3>
                  <span className="muted row-xs text-xs">
                    <Shield size={14} strokeWidth={1.5} />
                    <span>工作区隔离配置（Overlay 零污染挂载）</span>
                  </span>
                </div>

                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="scenario-name-input">场景名称</label>
                    <input
                      id="scenario-name-input"
                      className="input"
                      placeholder="例如：代码安全审计与修复"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      required
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="scenario-domain-select">适用领域</label>
                    <select
                      id="scenario-domain-select"
                      className="select"
                      value={preferredDomain}
                      onChange={(e) => setPreferredDomain(e.target.value as AgentDomain | '')}
                    >
                      <option value="">通用</option>
                      <option value="engineering">研发交付 (engineering)</option>
                      <option value="office">文档协同 (office)</option>
                    </select>
                  </div>
                </div>

                <div className="field">
                  <label htmlFor="scenario-desc-input">场景说明</label>
                  <textarea
                    id="scenario-desc-input"
                    className="textarea"
                    rows={2}
                    placeholder="描述该场景适用的任务类型与约束"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                </div>

                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="scenario-role-select">默认主控角色</label>
                    <select
                      id="scenario-role-select"
                      className="select"
                      value={defaultRoleId}
                      onChange={(e) => setDefaultRoleId(e.target.value)}
                    >
                      <option value="">跟随当前频道默认角色</option>
                      {rosterAgents.map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {agent.displayName} ({agent.adapterId})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="field">
                    <label htmlFor="scenario-isolation-select">工作区隔离配置</label>
                    <select
                      id="scenario-isolation-select"
                      className="select"
                      value={isolationMode}
                      onChange={(e) => setIsolationMode(e.target.value as IsolationMode)}
                    >
                      <option value="worktree">worktree（独立 Git 工作树隔离）</option>
                      <option value="local">local（原地目录安全修订）</option>
                    </select>
                  </div>
                </div>

                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="scenario-model-input">模型覆盖 (可选)</label>
                    <input
                      id="scenario-model-input"
                      className="input mono"
                      placeholder="留空则跟随角色默认模型"
                      value={modelOverride}
                      onChange={(e) => setModelOverride(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="scenario-effort-select">推理强度覆盖 (可选)</label>
                    <select
                      id="scenario-effort-select"
                      className="select"
                      value={effortOverride}
                      onChange={(e) => setEffortOverride(e.target.value as ReasoningEffort | '')}
                    >
                      <option value="">跟随角色默认</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                    </select>
                  </div>
                </div>

                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    className="matrix-check"
                    checked={autoApprovePlans}
                    onChange={(e) => setAutoApprovePlans(e.target.checked)}
                  />
                  <span>自动批准该场景下生成的执行计划（autoApprovePlans）</span>
                </label>
              </section>

              <section className="studio-section">
                <div className="studio-section-head">
                  <h3>挂载专属记忆块</h3>
                  <span className="muted mono text-xs">已选 {memoryBlockIds.length} 项</span>
                </div>

                {memoryBlocks.length === 0 ? (
                  <div className="muted text-xs">
                    暂无可选记忆块（可在「资产同步中心 → 记忆与规则」中创建）。
                    {memoryBlockIds.length > 0 ? ` 当前已绑定 ID：${memoryBlockIds.join(', ')}` : ''}
                  </div>
                ) : (
                  <div className="stack-xs">
                    {memoryBlocks.map((block) => {
                      const checked = memoryBlockIds.includes(block.id);
                      return (
                        <label key={block.id} className="check-row">
                          <span className="row-sm min-w-0">
                            <input
                              type="checkbox"
                              className="matrix-check"
                              checked={checked}
                              onChange={() => toggleMemoryBlock(block.id)}
                            />
                            <span className="stack-xs min-w-0">
                              <strong className="text-base">{block.title}</strong>
                              <span className="muted mono text-xs">
                                {block.name} · {block.scope} ·{' '}
                                {new TextEncoder().encode(block.contentMd).length} B
                              </span>
                            </span>
                          </span>
                          <span className={checked ? 'accent-text text-xs' : 'muted text-xs'}>
                            {checked ? '已挂载' : '未启用'}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="studio-section">
                <div className="studio-section-head">
                  <h3>按需挂载 MCP 与工具白名单</h3>
                  <span className="muted mono text-xs">已挂载 {mcpMounts.length} 个服务</span>
                </div>

                {mcpServers.length === 0 && mcpMounts.length === 0 ? (
                  <div className="muted text-xs">
                    暂无已注册 MCP 服务（可在「资产同步中心 → MCP Hub」中新增）。
                  </div>
                ) : (
                  <div className="stack-sm">
                    {mcpServers.map((srv) => {
                      const mount = mcpMounts.find((m) => m.mcpServerId === srv.id);
                      const mode =
                        mount?.allowedToolsMode ??
                        (mount && mount.enabledTools.length > 0 ? 'allowlist' : 'all');
                      return (
                        <div key={srv.id} className="surface-card">
                          <div className="row-between-wrap">
                            <label className="checkbox-label">
                              <input
                                type="checkbox"
                                className="matrix-check"
                                checked={mount !== undefined}
                                onChange={() => toggleMcpServer(srv.id, srv.name)}
                              />
                              <strong className="mono">{srv.name}</strong>
                              <span className="muted mono text-xs">
                                {srv.transport} · {srv.lifecycle}
                              </span>
                            </label>
                            {mount !== undefined ? (
                              <select
                                aria-label={`${srv.name} 工具过滤模式`}
                                className="select select-compact"
                                value={mode}
                                onChange={(e) =>
                                  updateMcpMountTools(
                                    srv.id,
                                    e.target.value as 'all' | 'allowlist',
                                  )
                                }
                              >
                                <option value="all">全部工具 (all)</option>
                                <option value="allowlist">白名单 (allowlist)</option>
                              </select>
                            ) : null}
                          </div>

                          {mount !== undefined && mode === 'allowlist' ? (
                            <div className="field">
                              <label htmlFor={`mcp-tools-${srv.id}`}>
                                允许调用的工具白名单（逗号分隔）
                              </label>
                              <input
                                id={`mcp-tools-${srv.id}`}
                                className="input mono"
                                placeholder="例如：search_docs, read_schema"
                                value={mount.enabledTools.join(', ')}
                                onChange={(e) =>
                                  updateMcpMountTools(srv.id, 'allowlist', e.target.value)
                                }
                              />
                            </div>
                          ) : null}
                        </div>
                      );
                    })}

                    {mcpMounts
                      .filter((m) => !mcpServers.some((srv) => srv.id === m.mcpServerId))
                      .map((m) => (
                        <div key={m.mcpServerId} className="surface-card">
                          <div className="row-between">
                            <span className="mono text-xs">
                              {m.name} ({m.mcpServerId}) · 工具：
                              {m.enabledTools.length > 0 ? m.enabledTools.join(', ') : '全部'}
                            </span>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => toggleMcpServer(m.mcpServerId, m.name)}
                            >
                              移除
                            </Button>
                          </div>
                        </div>
                      ))}
                  </div>
                )}
              </section>

              <section className="studio-section">
                <div className="studio-section-head">
                  <h3>角色动态技能授权（Role Skill Grants）</h3>
                  <span className="muted mono text-xs">{roleSkillGrants.length} 条授予规则</span>
                </div>

                <div className="row-wrap">
                  <select
                    aria-label="选择被授予技能的角色"
                    className="select select-compact"
                    value={newGrantRoleId}
                    onChange={(e) => setNewGrantRoleId(e.target.value)}
                  >
                    <option value="ALL">全体参与角色 (ALL)</option>
                    {rosterAgents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.displayName}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="选择要授予的技能"
                    className="select select-compact"
                    value={newGrantSkillId || skills[0]?.id || ''}
                    onChange={(e) => setNewGrantSkillId(e.target.value)}
                  >
                    {skills.length === 0 ? (
                      <option value="">暂无可用技能</option>
                    ) : (
                      skills.map((sk) => (
                        <option key={sk.id} value={sk.id}>
                          {sk.name}
                        </option>
                      ))
                    )}
                  </select>
                  <Button
                    size="sm"
                    disabled={skills.length === 0}
                    onClick={handleAddSkillGrant}
                  >
                    <Plus size={14} strokeWidth={1.5} />
                    <span>添加技能授权</span>
                  </Button>
                </div>

                {roleSkillGrants.length === 0 ? (
                  <div className="muted text-xs">该场景暂未配置角色临时技能授权。</div>
                ) : (
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>目标角色</th>
                        <th>授予技能</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {roleSkillGrants.flatMap((grant) => {
                        const agent =
                          grant.roleId === 'ALL'
                            ? null
                            : rosterAgents.find((a) => a.id === grant.roleId);
                        const targetLabel =
                          grant.roleId === 'ALL'
                            ? '全体参与角色 (ALL)'
                            : (agent?.displayName ?? grant.roleId);

                        return grant.skillIds.map((skillId) => {
                          const skillName = skills.find((s) => s.id === skillId)?.name ?? skillId;
                          const alreadyPermanent = agent?.skillIds.includes(skillId) ?? false;
                          return (
                            <tr key={`${grant.roleId}:${skillId}`}>
                              <td>{targetLabel}</td>
                              <td className="mono text-xs">{skillName}</td>
                              <td>
                                <div className="row-xs">
                                  {!creatingNew &&
                                  activeScenarioPreview !== null &&
                                  grant.roleId !== 'ALL' &&
                                  !alreadyPermanent ? (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      disabled={mutating}
                                      onClick={() => {
                                        void handlePromoteGrant(grant.roleId, skillId);
                                      }}
                                    >
                                      <ArrowUpRight size={14} strokeWidth={1.5} />
                                      <span>提升为角色长期技能</span>
                                    </Button>
                                  ) : alreadyPermanent ? (
                                    <Badge variant="success">已固化</Badge>
                                  ) : null}
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => handleRemoveGrantSkill(grant.roleId, skillId)}
                                  >
                                    移除
                                  </Button>
                                </div>
                              </td>
                            </tr>
                          );
                        });
                      })}
                    </tbody>
                  </table>
                )}
              </section>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
