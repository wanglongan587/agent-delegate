import type {
  ChannelMember,
  DefaultResponderMode,
  GroupRoom,
  RosterAgent,
} from '@agent-delegate/contracts';
import { RefreshCw } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { getAgentAvailability } from '../../shared/lib/engine-availability.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button, Modal } from '../../shared/ui/index.js';
import { useChatStore } from '../../stores/chat-store.js';
import {
  RoomAvailableRosterSection,
  RoomCurrentMembersSection,
  RoomStrategySection,
} from './RoomMembersSections.js';

interface RoomMembersModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly channelId: string | null;
  readonly channelTitle: string;
}

export function RoomMembersModal({
  open,
  onClose,
  channelId,
  channelTitle,
}: RoomMembersModalProps): ReactElement | null {
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const initialDataLoaded = useAppStore((s) => s.initialDataLoaded);
  const driversModels = useAppStore((s) => s.driversModels);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const openSettings = useAppStore((s) => s.openSettings);
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const channelMembers = useChatStore((s) => s.channelMembers);
  const addChannelMember = useChatStore((s) => s.addChannelMember);
  const updateChannelMember = useChatStore((s) => s.updateChannelMember);
  const removeChannelMember = useChatStore((s) => s.removeChannelMember);
  const updateChannel = useChatStore((s) => s.updateChannel);

  const activeGroupChannel: GroupRoom | null = useMemo(() => {
    if (channelId === null) {
      return null;
    }
    for (const list of Object.values(channelsByWorkspace)) {
      const found = list.find((c) => c.id === channelId);
      if (found !== undefined && found.type === 'group') {
        return found;
      }
    }
    return null;
  }, [channelsByWorkspace, channelId]);

  const membersRecord = channelId !== null ? channelMembers[channelId] : undefined;
  const membersLoading = channelId !== null && membersRecord === undefined;
  const members: readonly ChannelMember[] = membersRecord ?? [];
  const rosterLoading = !initialDataLoaded && rosterAgents.length === 0;

  const rosterMap = useMemo(() => {
    const map = new Map<string, RosterAgent>();
    for (const agent of rosterAgents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [rosterAgents]);

  const memberIds = useMemo(() => new Set(members.map((m) => m.rosterAgentId)), [members]);
  const availableAgents = useMemo(
    () => rosterAgents.filter((a) => a.enabled && !memberIds.has(a.id)),
    [rosterAgents, memberIds],
  );
  const hasEnabledRosterAgents = useMemo(
    () => rosterAgents.some((a) => a.enabled),
    [rosterAgents],
  );

  const [roleDrafts, setRoleDrafts] = useState<Readonly<Record<string, string>>>({});
  const [newRoleDrafts, setNewRoleDrafts] = useState<Readonly<Record<string, string>>>({});
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);
  const [savingStrategy, setSavingStrategy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [strategyResetFailed, setStrategyResetFailed] = useState(false);

  const syncedServerRolesRef = useRef<Record<string, string>>({});
  const latestMembersRef = useRef<readonly ChannelMember[]>(members);
  latestMembersRef.current = members;

  const currentMode: DefaultResponderMode = activeGroupChannel?.defaultResponderMode ?? 'auto';
  const currentMemberId = activeGroupChannel?.defaultResponderMemberId ?? null;
  const leadAgentId = members[0]?.rosterAgentId ?? null;
  const leadName =
    leadAgentId !== null ? (rosterMap.get(leadAgentId)?.displayName ?? leadAgentId) : null;
  const leadAgent = leadAgentId !== null ? rosterMap.get(leadAgentId) : undefined;
  const leadAvailability =
    leadAgent !== undefined ? getAgentAvailability(leadAgent, driversModels) : null;

  useEffect(() => {
    if (!open) {
      return;
    }
    const nextDrafts: Record<string, string> = {};
    const nextServerRoles: Record<string, string> = {};
    for (const member of latestMembersRef.current) {
      const role = member.roleInRoom ?? '';
      nextDrafts[member.rosterAgentId] = role;
      nextServerRoles[member.rosterAgentId] = role;
    }
    syncedServerRolesRef.current = nextServerRoles;
    setRoleDrafts(nextDrafts);
    setNewRoleDrafts({});
    setError(null);
    setStrategyResetFailed(false);
    setBusyAgentId(null);
    setSavingStrategy(false);
  }, [open, channelId]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const prevServerRoles = syncedServerRolesRef.current;
    const nextServerRoles: Record<string, string> = {};
    for (const member of members) {
      nextServerRoles[member.rosterAgentId] = member.roleInRoom ?? '';
    }
    setRoleDrafts((prev) => {
      const next: Record<string, string> = {};
      let changed = false;
      for (const member of members) {
        const id = member.rosterAgentId;
        const serverRole = nextServerRoles[id] ?? '';
        const prevServerRole = prevServerRoles[id];
        const prevDraft = prev[id];
        if (prevDraft === undefined) {
          next[id] = serverRole;
          changed = true;
        } else if (
          prevServerRole !== undefined &&
          prevDraft === prevServerRole &&
          serverRole !== prevServerRole
        ) {
          next[id] = serverRole;
          changed = true;
        } else {
          next[id] = prevDraft;
        }
      }
      if (!changed && Object.keys(prev).length === members.length) {
        return prev;
      }
      return next;
    });
    syncedServerRolesRef.current = nextServerRoles;
  }, [open, members]);

  async function handleStrategyChange(
    mode: DefaultResponderMode,
    memberId: string | null,
  ): Promise<void> {
    if (channelId === null || savingStrategy) {
      return;
    }
    setSavingStrategy(true);
    setError(null);
    setStrategyResetFailed(false);
    try {
      const nextMemberId =
        mode === 'member'
          ? memberId && memberIds.has(memberId)
            ? memberId
            : (members[0]?.rosterAgentId ?? null)
          : null;
      await updateChannel(channelId, {
        defaultResponderMode: nextMemberId === null ? 'auto' : mode,
        defaultResponderMemberId: nextMemberId,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新默认回复策略失败。');
    } finally {
      setSavingStrategy(false);
    }
  }

  async function handleSaveRole(agentId: string): Promise<void> {
    if (channelId === null) {
      return;
    }
    setBusyAgentId(agentId);
    setError(null);
    try {
      const nextRole = (roleDrafts[agentId] ?? '').trim();
      const updated = await updateChannelMember(channelId, agentId, {
        roleInRoom: nextRole.length > 0 ? nextRole : null,
      });
      const savedRole = updated.roleInRoom ?? '';
      syncedServerRolesRef.current[agentId] = savedRole;
      setRoleDrafts((prev) => ({
        ...prev,
        [agentId]: savedRole,
      }));
      pushNotification('success', '成员分工已更新', '群聊成员分工已实时生效。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新成员分工失败。');
    } finally {
      setBusyAgentId(null);
    }
  }

  async function handleRemoveMember(agentId: string): Promise<void> {
    if (channelId === null) {
      return;
    }
    setBusyAgentId(agentId);
    setError(null);
    setStrategyResetFailed(false);
    try {
      await removeChannelMember(channelId, agentId);
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除成员失败。');
      setBusyAgentId(null);
      return;
    }

    if (currentMode === 'member' && currentMemberId === agentId) {
      try {
        await updateChannel(channelId, {
          defaultResponderMode: 'auto',
          defaultResponderMemberId: null,
        });
      } catch (err) {
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : '更新默认回复策略失败。';
        setStrategyResetFailed(true);
        setError(`成员已从群聊移出，但重置默认回复策略失败（${msg}）。请重试切回 Auto 智能路由。`);
        pushNotification(
          'warning',
          '默认回复策略未重置',
          '成员已移出，但默认回复策略未能切回智能路由，请重试或手动调整。',
        );
        setBusyAgentId(null);
        return;
      }
    }

    pushNotification('info', '已移除群聊成员', '成员已从当前群聊移出。');
    setBusyAgentId(null);
  }

  async function handleAddMember(agentId: string): Promise<void> {
    if (channelId === null) {
      return;
    }
    setBusyAgentId(agentId);
    setError(null);
    try {
      const roleInRoom = (newRoleDrafts[agentId] ?? '').trim();
      await addChannelMember(channelId, {
        rosterAgentId: agentId,
        roleInRoom: roleInRoom.length > 0 ? roleInRoom : null,
      });
      setNewRoleDrafts((prev) => {
        const next = { ...prev };
        delete next[agentId];
        return next;
      });
      pushNotification('success', '已添加群聊成员', '新成员已加入当前群聊。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '添加成员失败。');
    } finally {
      setBusyAgentId(null);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`群成员与默认回复 · ${channelTitle}`}
      subtitle="管理群成员、默认回复策略与成员职责分工（第 1 位成员为自动路由兜底主责人 Lead）。"
      maxWidth={680}
      footer={
        <Button variant="primary" onClick={onClose}>
          完成
        </Button>
      }
    >
      {error !== null ? (
        <div role="alert" className="form-error">
          <span className="min-w-0 flex-1">{error}</span>
          {strategyResetFailed ? (
            <Button
              size="sm"
              variant="ghost"
              id="btn-retry-reset-strategy"
              loading={savingStrategy}
              disabled={savingStrategy}
              onClick={() => {
                void handleStrategyChange('auto', null);
              }}
            >
              <RefreshCw size={13} strokeWidth={1.6} aria-hidden="true" />
              <span>重试切回 Auto 智能路由</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      <RoomStrategySection
        membersLoading={membersLoading}
        members={members}
        rosterMap={rosterMap}
        currentMode={currentMode}
        currentMemberId={currentMemberId}
        leadName={leadName}
        leadAvailability={leadAvailability}
        savingStrategy={savingStrategy}
        onStrategyChange={handleStrategyChange}
      />

      <RoomCurrentMembersSection
        membersLoading={membersLoading}
        members={members}
        rosterMap={rosterMap}
        driversModels={driversModels}
        roleDrafts={roleDrafts}
        busyAgentId={busyAgentId}
        onChangeRoleDraft={(agentId, value) =>
          setRoleDrafts((prev) => ({ ...prev, [agentId]: value }))
        }
        onSaveRole={handleSaveRole}
        onRemoveMember={handleRemoveMember}
      />

      <RoomAvailableRosterSection
        rosterLoading={rosterLoading}
        rosterAgents={rosterAgents}
        hasEnabledRosterAgents={hasEnabledRosterAgents}
        availableAgents={availableAgents}
        driversModels={driversModels}
        newRoleDrafts={newRoleDrafts}
        busyAgentId={busyAgentId}
        onOpenRosterStudio={() => {
          onClose();
          openSettings('roster');
        }}
        onChangeNewRoleDraft={(agentId, value) =>
          setNewRoleDrafts((prev) => ({ ...prev, [agentId]: value }))
        }
        onAddMember={handleAddMember}
      />
    </Modal>
  );
}
