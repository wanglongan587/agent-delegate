import {
  ADAPTER_IDS,
  type ChannelType,
  type RoomMode,
  type TrustMode,
  type Workspace,
} from '@agent-delegate/shared';
import {
  BookOpen,
  Bot,
  Hash,
  MessageSquare,
  Moon,
  Plus,
  RefreshCw,
  Settings,
  Sparkles,
  Stethoscope,
  Sun,
  Users,
} from 'lucide-react';
import { type ReactElement, useState } from 'react';
import { type WsConnectionStatus } from '../../lib/ws-client.js';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { ChannelModal } from '../modals/ChannelModal.js';
import { MemoryDrawer, type MemoryTab } from '../modals/MemoryDrawer.js';
import { RosterModal } from '../modals/RosterModal.js';
import { SkillsDoctorModal, type SkillsDoctorTab } from '../modals/SkillsDoctorModal.js';
import { WorkspaceModal } from '../modals/WorkspaceModal.js';
import { Badge, type BadgeVariant, Button } from '../ui/index.js';

export interface LeftSidebarProps {
  readonly className?: string;
}

function wsStatusVariant(status: WsConnectionStatus): BadgeVariant {
  switch (status) {
    case 'LIVE':
      return 'success';
    case 'REPLAYING':
      return 'info';
    case 'CONNECTING':
      return 'warning';
    case 'AUTH_ERROR':
      return 'danger';
    case 'DISCONNECTED':
      return 'default';
  }
}

function wsStatusLabel(status: WsConnectionStatus): string {
  switch (status) {
    case 'LIVE':
      return '在线 · LIVE';
    case 'REPLAYING':
      return '重放 · REPLAYING';
    case 'CONNECTING':
      return '连接中';
    case 'AUTH_ERROR':
      return '鉴权失败';
    case 'DISCONNECTED':
      return '未连接';
  }
}

function trustModeLabel(mode: TrustMode): string {
  switch (mode) {
    case 'strict':
      return '严格模式';
    case 'sandbox_smart':
      return '智能沙箱';
    case 'full_trust':
      return '全信任';
  }
}

function roomModeLabel(mode: RoomMode): string {
  switch (mode) {
    case 'consensus':
      return '共识模式';
    case 'debate':
      return '红蓝辩论';
    case 'roleplay':
      return '角色扮演';
  }
}

export function LeftSidebar({ className }: LeftSidebarProps): ReactElement {
  const theme = useAppStore((s) => s.theme);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const runtimeStatus = useAppStore((s) => s.runtimeStatus);

  const setTheme = useAppStore((s) => s.setTheme);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const initPresets = useAppStore((s) => s.initPresets);
  const refreshRuntimeStatus = useAppStore((s) => s.refreshRuntimeStatus);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const loadWorkspaceChannels = useChatStore((s) => s.loadWorkspaceChannels);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const loadRequirementCards = useChatStore((s) => s.loadRequirementCards);

  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);
  const selectPlan = usePlanStore((s) => s.selectPlan);

  const [wsModalOpen, setWsModalOpen] = useState(false);
  const [editingWorkspace, setEditingWorkspace] = useState<Workspace | null>(null);
  const [channelModalOpen, setChannelModalOpen] = useState(false);
  const [channelModalType, setChannelModalType] = useState<ChannelType>('group');
  const [memoryDrawerOpen, setMemoryDrawerOpen] = useState(false);
  const [memoryInitialTab, setMemoryInitialTab] = useState<MemoryTab>('workspace');
  const [memoryAgentId, setMemoryAgentId] = useState<string | null>(null);
  const [rosterModalOpen, setRosterModalOpen] = useState(false);
  const [skillsModalOpen, setSkillsModalOpen] = useState(false);
  const [skillsInitialTab, setSkillsInitialTab] = useState<SkillsDoctorTab>('library');
  const [presetBusy, setPresetBusy] = useState(false);
  const [quotaRefreshing, setQuotaRefreshing] = useState(false);

  const selectedWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId) ?? null;
  const gitWorkspaces = workspaces.filter((ws) => ws.repoPath !== null);
  const repolessWorkspaces = workspaces.filter((ws) => ws.repoPath === null);
  const workspaceChannels =
    selectedWorkspaceId !== null ? (channelsByWorkspace[selectedWorkspaceId] ?? []) : [];
  const plannerChannels = workspaceChannels.filter((c) => c.type === 'planner');
  const groupRooms = workspaceChannels.filter((c) => c.type === 'group');

  function handleWorkspaceChange(nextWorkspaceId: string): void {
    const id = nextWorkspaceId.length > 0 ? nextWorkspaceId : null;
    selectWorkspace(id);
    void selectChannel(null);
    void usePlanStore.getState().selectPlan(null);
    if (id !== null) {
      void Promise.all([
        loadWorkspaceChannels(id),
        loadWorkspacePlans(id),
        loadRequirementCards(id),
      ]).catch((err) => {
        pushNotification(
          'error',
          '工作空间加载失败',
          err instanceof Error ? err.message : '无法加载工作空间数据。',
        );
      });
    }
  }

  function handleSelectChannel(channelId: string): void {
    void selectChannel(channelId).catch((err) => {
      pushNotification(
        'error',
        '频道加载失败',
        err instanceof Error ? err.message : '无法打开该频道。',
      );
    });
    const channel = workspaceChannels.find((c) => c.id === channelId);
    if (channel?.type === 'planner' && channel.activePlanId !== null) {
      void selectPlan(channel.activePlanId).catch((err) => {
        pushNotification(
          'warning',
          '执行计划加载失败',
          err instanceof Error ? err.message : '无法加载当前执行计划。',
        );
      });
    }
  }

  async function handleInitPresets(): Promise<void> {
    setPresetBusy(true);
    try {
      await initPresets({ forceRefreshAdapters: false });
      pushNotification(
        'success',
        '预置阵容已初始化',
        '默认研发角色、技能库与房间模板已就绪。',
      );
    } catch (err) {
      pushNotification(
        'error',
        '初始化预置阵容失败',
        err instanceof Error ? err.message : '无法初始化预置阵容。',
      );
    } finally {
      setPresetBusy(false);
    }
  }

  async function handleRefreshQuota(): Promise<void> {
    setQuotaRefreshing(true);
    try {
      await refreshRuntimeStatus(true);
    } catch (err) {
      pushNotification(
        'warning',
        '刷新额度失败',
        err instanceof Error ? err.message : '无法刷新运行时状态。',
      );
    } finally {
      setQuotaRefreshing(false);
    }
  }

  const activeRuns = runtimeStatus?.activeRuns ?? 0;
  const globalMaxParallel = runtimeStatus?.globalMaxParallel ?? 0;
  const codexQuota = runtimeStatus?.codexQuota ?? null;
  const primaryUsed = codexQuota?.primary?.usedPercent ?? null;
  const secondaryUsed = codexQuota?.secondary?.usedPercent ?? null;
  const quotaBarClass =
    codexQuota?.blocked || (primaryUsed !== null && primaryUsed >= 85)
      ? 'quota-fill danger'
      : primaryUsed !== null && primaryUsed >= 70
        ? 'quota-fill warn'
        : 'quota-fill';

  return (
    <aside className={className ? `left-sidebar ${className}` : 'left-sidebar'}>
      <div className="sidebar-top">
        <div className="sidebar-brand">
          <Bot size={18} style={{ color: 'var(--accent-primary)' }} />
          <span>Agent Delegate</span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          aria-label={theme === 'dark' ? '切换为浅色主题' : '切换为深色主题'}
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
        >
          {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
        </Button>
      </div>

      <div className="sidebar-scroll">
        {/* Workspace Switcher */}
        <section className="sidebar-section" aria-label="工作空间">
          <div className="sidebar-section-header">
            <span>工作空间</span>
            <div style={{ display: 'flex', gap: 4 }}>
              <Button
                size="sm"
                variant="ghost"
                aria-label="新建工作空间"
                onClick={() => {
                  setEditingWorkspace(null);
                  setWsModalOpen(true);
                }}
              >
                <Plus size={13} />
              </Button>
              {selectedWorkspace !== null ? (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="编辑工作空间"
                  onClick={() => {
                    setEditingWorkspace(selectedWorkspace);
                    setWsModalOpen(true);
                  }}
                >
                  <Settings size={13} />
                </Button>
              ) : null}
            </div>
          </div>

          <select
            aria-label="Workspace selector"
            className="select"
            value={selectedWorkspaceId ?? ''}
            onChange={(e) => handleWorkspaceChange(e.target.value)}
          >
            {workspaces.length === 0 ? (
              <option value="">暂无工作空间</option>
            ) : (
              <>
                {gitWorkspaces.length > 0 ? (
                  <optgroup label="Git 仓库空间">
                    {gitWorkspaces.map((ws) => (
                      <option key={ws.id} value={ws.id}>
                        {ws.name}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {repolessWorkspaces.length > 0 ? (
                  <optgroup label="无仓库自由空间">
                    {repolessWorkspaces.map((ws) => (
                      <option key={ws.id} value={ws.id}>
                        {ws.name}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </>
            )}
          </select>

          {selectedWorkspace !== null ? (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginTop: 4 }}>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                <Badge variant={selectedWorkspace.repoPath !== null ? 'info' : 'purple'}>
                  {selectedWorkspace.repoPath !== null
                    ? `Git · ${selectedWorkspace.defaultBranch ?? 'main'}`
                    : '自由空间'}
                </Badge>
                <Badge>{trustModeLabel(selectedWorkspace.defaultTrustMode)}</Badge>
              </div>
              <Button
                size="sm"
                onClick={() => {
                  setMemoryInitialTab('workspace');
                  setMemoryAgentId(null);
                  setMemoryDrawerOpen(true);
                }}
              >
                <BookOpen size={12} />
                <span>记忆管理</span>
              </Button>
            </div>
          ) : null}
        </section>

        {/* Planner Channels */}
        <section className="sidebar-section" aria-label="规划频道">
          <div className="sidebar-section-header">
            <span>规划频道</span>
            <Button
              size="sm"
              variant="ghost"
              aria-label="新建规划频道"
              disabled={selectedWorkspaceId === null}
              onClick={() => {
                setChannelModalType('planner');
                setChannelModalOpen(true);
              }}
            >
              <Plus size={13} />
            </Button>
          </div>
          {plannerChannels.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '2px 4px' }}>
              暂无规划频道
            </div>
          ) : (
            plannerChannels.map((ch) => (
              <button
                key={ch.id}
                type="button"
                className={`sidebar-item${selectedChannelId === ch.id ? ' active' : ''}`}
                onClick={() => handleSelectChannel(ch.id)}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <Hash size={13} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {ch.title}
                  </span>
                </span>
                {ch.activePlanId !== null ? <Badge variant="info">计划中</Badge> : null}
              </button>
            ))
          )}
        </section>

        {/* Group Rooms */}
        <section className="sidebar-section" aria-label="群聊房间">
          <div className="sidebar-section-header">
            <span>群聊房间</span>
            <Button
              size="sm"
              variant="ghost"
              aria-label="新建群聊房间"
              disabled={selectedWorkspaceId === null}
              onClick={() => {
                setChannelModalType('group');
                setChannelModalOpen(true);
              }}
            >
              <Plus size={13} />
            </Button>
          </div>
          {groupRooms.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '2px 4px' }}>
              暂无群聊房间
            </div>
          ) : (
            groupRooms.map((ch) => (
              <button
                key={ch.id}
                type="button"
                className={`sidebar-item${selectedChannelId === ch.id ? ' active' : ''}`}
                style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4 }}
                onClick={() => handleSelectChannel(ch.id)}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <MessageSquare size={13} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {ch.title}
                  </span>
                </span>
                {ch.type === 'group' ? (
                  <span style={{ display: 'flex', gap: 4, flexWrap: 'wrap', paddingLeft: 19 }}>
                    {ch.isPausedForUser ? <Badge variant="warning">已暂停</Badge> : null}
                    <Badge>{roomModeLabel(ch.roomMode)}</Badge>
                  </span>
                ) : null}
              </button>
            ))
          )}
        </section>

        {/* Global Assets & Presets */}
        <section className="sidebar-section" aria-label="全局资产与体检">
          <div className="sidebar-section-header">
            <span>资产与体检</span>
          </div>
          <button
            type="button"
            className="sidebar-item"
            onClick={() => setRosterModalOpen(true)}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Users size={14} />
              <span>角色花名册</span>
            </span>
            <Badge>{rosterAgents.length}</Badge>
          </button>

          <button
            type="button"
            className="sidebar-item"
            onClick={() => {
              setSkillsInitialTab('library');
              setSkillsModalOpen(true);
            }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Stethoscope size={14} />
              <span>技能与体检</span>
            </span>
            <span style={{ display: 'flex', gap: 4 }}>
              <Badge>{skills.length}</Badge>
              {doctorReport !== null ? (
                <Badge variant={doctorReport.ok ? 'success' : 'warning'}>
                  {doctorReport.ok ? '正常' : '需检查'}
                </Badge>
              ) : null}
            </span>
          </button>

          <Button
            size="sm"
            loading={presetBusy}
            onClick={() => {
              void handleInitPresets();
            }}
          >
            <Sparkles size={13} />
            <span>初始化预置阵容</span>
          </Button>
        </section>
      </div>

      {/* Bottom StatusBar */}
      <footer className="sidebar-footer" aria-label="Runtime status bar">
        <div className="status-bar">
          <div className="status-row">
            <span>
              并发：<strong>{activeRuns} / {globalMaxParallel}</strong>
            </span>
            <Badge variant={wsStatusVariant(wsStatus)}>{wsStatusLabel(wsStatus)}</Badge>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {ADAPTER_IDS.map((adapterId) => {
              const count = runtimeStatus?.perAdapterActive[adapterId] ?? 0;
              return (
                <Badge
                  key={adapterId}
                  adapterId={adapterId}
                  variant={count > 0 ? 'info' : 'default'}
                >
                  {adapterId}: {count}
                </Badge>
              );
            })}
          </div>

          <div className="status-row">
            <span>
              Codex 额度：
              {primaryUsed !== null ? `${Math.round(primaryUsed)}%` : '暂无'}
              {secondaryUsed !== null ? `（周额度：${Math.round(secondaryUsed)}%）` : ''}
            </span>
            <Button
              size="sm"
              variant="ghost"
              aria-label="刷新运行时额度"
              loading={quotaRefreshing}
              onClick={() => {
                void handleRefreshQuota();
              }}
            >
              <RefreshCw size={12} />
            </Button>
          </div>

          {primaryUsed !== null ? (
            <div className="quota-track" aria-label={`Codex 额度已使用 ${primaryUsed}%`}>
              <div
                className={quotaBarClass}
                style={{ width: `${Math.min(100, Math.max(0, primaryUsed))}%` }}
              />
            </div>
          ) : null}

          {codexQuota?.blocked && codexQuota.blockedReason ? (
            <div style={{ color: 'var(--status-danger)', fontSize: 11 }}>
              {codexQuota.blockedReason}
            </div>
          ) : null}

          <div className="status-row">
            <span>轮次：{runtimeStatus?.usage.turns ?? 0}</span>
            <span>Token：{runtimeStatus?.usage.totalTokens ?? 0}</span>
          </div>
        </div>
      </footer>

      <WorkspaceModal
        open={wsModalOpen}
        onClose={() => setWsModalOpen(false)}
        workspace={editingWorkspace}
        onSaved={(ws) => {
          selectWorkspace(ws.id);
          void Promise.all([
            loadWorkspaceChannels(ws.id),
            loadWorkspacePlans(ws.id),
            loadRequirementCards(ws.id),
          ]).catch((err) => {
            pushNotification(
              'warning',
              '工作空间刷新警告',
              err instanceof Error ? err.message : '无法刷新工作空间数据。',
            );
          });
        }}
      />

      <ChannelModal
        open={channelModalOpen}
        onClose={() => setChannelModalOpen(false)}
        workspaceId={selectedWorkspaceId}
        initialType={channelModalType}
      />

      <MemoryDrawer
        open={memoryDrawerOpen}
        onClose={() => setMemoryDrawerOpen(false)}
        initialTab={memoryInitialTab}
        initialAgentId={memoryAgentId}
      />

      <RosterModal
        open={rosterModalOpen}
        onClose={() => setRosterModalOpen(false)}
        onOpenAgentMemo={(agentId) => {
          setRosterModalOpen(false);
          setMemoryInitialTab('agent');
          setMemoryAgentId(agentId);
          setMemoryDrawerOpen(true);
        }}
      />

      <SkillsDoctorModal
        open={skillsModalOpen}
        onClose={() => setSkillsModalOpen(false)}
        initialTab={skillsInitialTab}
      />
    </aside>
  );
}
