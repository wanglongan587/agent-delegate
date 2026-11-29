import {
  ADAPTER_IDS,
  type ChannelType,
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
          'Workspace Load Failed',
          err instanceof Error ? err.message : 'Unable to load workspace data.',
        );
      });
    }
  }

  function handleSelectChannel(channelId: string): void {
    void selectChannel(channelId).catch((err) => {
      pushNotification(
        'error',
        'Channel Load Failed',
        err instanceof Error ? err.message : 'Unable to open channel.',
      );
    });
    const channel = workspaceChannels.find((c) => c.id === channelId);
    if (channel?.type === 'planner' && channel.activePlanId !== null) {
      void selectPlan(channel.activePlanId).catch((err) => {
        pushNotification(
          'warning',
          'Plan Load Failed',
          err instanceof Error ? err.message : 'Unable to load active plan.',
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
        'Presets Initialized',
        'Default engineering roster, skills, and room templates are ready.',
      );
    } catch (err) {
      pushNotification(
        'error',
        'Preset Init Failed',
        err instanceof Error ? err.message : 'Failed to initialize presets.',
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
        'Quota Refresh Failed',
        err instanceof Error ? err.message : 'Failed to refresh runtime status.',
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
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
        >
          {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
        </Button>
      </div>

      <div className="sidebar-scroll">
        {/* Workspace Switcher */}
        <section className="sidebar-section" aria-label="Workspaces">
          <div className="sidebar-section-header">
            <span>Workspace</span>
            <div style={{ display: 'flex', gap: 4 }}>
              <Button
                size="sm"
                variant="ghost"
                aria-label="New workspace"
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
                  aria-label="Edit workspace"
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
              <option value="">No workspaces yet</option>
            ) : (
              workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name}
                </option>
              ))
            )}
          </select>

          {selectedWorkspace !== null ? (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginTop: 4 }}>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                <Badge variant={selectedWorkspace.repoPath !== null ? 'info' : 'purple'}>
                  {selectedWorkspace.repoPath !== null
                    ? `Git · ${selectedWorkspace.defaultBranch ?? 'main'}`
                    : 'Repo-less'}
                </Badge>
                <Badge>{selectedWorkspace.defaultTrustMode}</Badge>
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
                <span>Memory</span>
              </Button>
            </div>
          ) : null}
        </section>

        {/* Planner Channels */}
        <section className="sidebar-section" aria-label="Planner Channels">
          <div className="sidebar-section-header">
            <span>Planner Channels</span>
            <Button
              size="sm"
              variant="ghost"
              aria-label="New Planner Channel"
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
              No planner channels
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
                  <Hash size={13} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {ch.title}
                  </span>
                </span>
                {ch.activePlanId !== null ? <Badge variant="info">Plan</Badge> : null}
              </button>
            ))
          )}
        </section>

        {/* Group Rooms */}
        <section className="sidebar-section" aria-label="Group Rooms">
          <div className="sidebar-section-header">
            <span>Group Rooms</span>
            <Button
              size="sm"
              variant="ghost"
              aria-label="New Group Room"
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
              No group rooms
            </div>
          ) : (
            groupRooms.map((ch) => (
              <button
                key={ch.id}
                type="button"
                className={`sidebar-item${selectedChannelId === ch.id ? ' active' : ''}`}
                onClick={() => handleSelectChannel(ch.id)}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <MessageSquare size={13} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {ch.title}
                  </span>
                </span>
                {ch.type === 'group' ? (
                  <span style={{ display: 'flex', gap: 4 }}>
                    {ch.isPausedForUser ? <Badge variant="warning">Paused</Badge> : null}
                    <Badge>{ch.roomMode}</Badge>
                  </span>
                ) : null}
              </button>
            ))
          )}
        </section>

        {/* Global Assets & Presets */}
        <section className="sidebar-section" aria-label="Assets and Diagnostics">
          <div className="sidebar-section-header">
            <span>Assets &amp; Diagnostics</span>
          </div>
          <button
            type="button"
            className="sidebar-item"
            onClick={() => setRosterModalOpen(true)}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Users size={14} />
              <span>Agent Roster</span>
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
              <span>Skills &amp; Doctor</span>
            </span>
            <span style={{ display: 'flex', gap: 4 }}>
              <Badge>{skills.length}</Badge>
              {doctorReport !== null ? (
                <Badge variant={doctorReport.ok ? 'success' : 'warning'}>
                  {doctorReport.ok ? 'OK' : 'Check'}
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
            <span>Initialize Presets</span>
          </Button>
        </section>
      </div>

      {/* Bottom StatusBar */}
      <footer className="sidebar-footer" aria-label="Runtime status bar">
        <div className="status-bar">
          <div className="status-row">
            <span>
              Concurrency: <strong>{activeRuns} / {globalMaxParallel}</strong>
            </span>
            <Badge variant={wsStatusVariant(wsStatus)}>{wsStatus}</Badge>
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
              Codex Quota:{' '}
              {primaryUsed !== null ? `${Math.round(primaryUsed)}%` : 'N/A'}
              {secondaryUsed !== null ? ` (5h/wk: ${Math.round(secondaryUsed)}%)` : ''}
            </span>
            <Button
              size="sm"
              variant="ghost"
              aria-label="Refresh runtime quota"
              loading={quotaRefreshing}
              onClick={() => {
                void handleRefreshQuota();
              }}
            >
              <RefreshCw size={12} />
            </Button>
          </div>

          {primaryUsed !== null ? (
            <div className="quota-track" aria-label={`Codex quota ${primaryUsed}% used`}>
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
            <span>Turns: {runtimeStatus?.usage.turns ?? 0}</span>
            <span>Tokens: {runtimeStatus?.usage.totalTokens ?? 0}</span>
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
              'Workspace Refresh Warning',
              err instanceof Error ? err.message : 'Unable to refresh workspace.',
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
