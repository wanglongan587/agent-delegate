import type {
  ChannelMember,
  DefaultResponderMode,
  GroupRoom,
  RosterAgent,
} from '@agent-delegate/contracts';
import { Plus, RefreshCw, Trash2 } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { adapterDisplayName, getAgentAvailability } from '../../shared/lib/engine-availability.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { Badge, Button, Modal } from '../../shared/ui/index.js';

export interface RoomMembersModalProps {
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

  // M14-013: 仅在弹窗打开或切换频道时全量初始化草稿；后续 members 刷新只做增量合并，绝不擦除未保存编辑。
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
        } else if (prevServerRole !== undefined && prevDraft === prevServerRole && serverRole !== prevServerRole) {
          // 未被用户编辑过的行跟随服务端最新值同步
          next[id] = serverRole;
          changed = true;
        } else {
          // 用户已有未保存改动，完整保留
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
          ? (memberId && memberIds.has(memberId) ? memberId : (members[0]?.rosterAgentId ?? null))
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
        const msg = err instanceof Error && err.message.trim().length > 0 ? err.message : '更新默认回复策略失败。';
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

      <section className="stack-sm" aria-label="群默认回复策略">
        <div className="row-between">
          <strong className="text-sm">默认回复策略（未 @ 提及成员时）</strong>
          <span className="form-hint">
            {membersLoading
              ? '正在读取群成员…'
              : leadName !== null
                ? `当前 Lead：${leadName}${
                    leadAvailability !== null && !leadAvailability.available
                      ? `（当前不可用：${leadAvailability.label}；发言前将自动降级到首位可用成员）`
                      : ''
                  }`
                : '还没有成员：加入成员后这里会显示 Lead'}
          </span>
        </div>

        <div className="room-strategy-list">
          <label className="room-strategy-row">
            <span className="row-sm min-w-0">
              <input
                type="radio"
                name="default-responder-mode"
                value="auto"
                checked={currentMode === 'auto'}
                disabled={savingStrategy}
                onChange={() => {
                  void handleStrategyChange('auto', null);
                }}
              />
              <span>
                <strong>Auto 智能路由</strong>
                <span className="muted text-xs" style={{ marginLeft: '8px' }}>
                  自动匹配最合适成员，不确定时由 Lead 兜底作答
                </span>
              </span>
            </span>
          </label>

          <label className="room-strategy-row">
            <span className="row-sm min-w-0">
              <input
                type="radio"
                name="default-responder-mode"
                value="member"
                checked={currentMode === 'member'}
                disabled={savingStrategy || members.length === 0}
                onChange={() => {
                  void handleStrategyChange(
                    'member',
                    currentMemberId ?? members[0]?.rosterAgentId ?? null,
                  );
                }}
              />
              <span>
                <strong>指定成员回复</strong>
              </span>
            </span>

            {currentMode === 'member' && members.length > 0 ? (
              <select
                aria-label="指定默认回复成员"
                className="select select-compact"
                value={currentMemberId ?? members[0]?.rosterAgentId ?? ''}
                disabled={savingStrategy}
                onChange={(e) => {
                  void handleStrategyChange('member', e.target.value);
                }}
              >
                {members.map((m) => {
                  const ag = rosterMap.get(m.rosterAgentId);
                  return (
                    <option key={m.rosterAgentId} value={m.rosterAgentId}>
                      {ag?.displayName ?? m.rosterAgentId}
                    </option>
                  );
                })}
              </select>
            ) : null}
          </label>
        </div>
      </section>

      <section className="stack-md section-divider" aria-label="当前群成员">
        <div className="row-between">
          <strong className="text-sm">
            {membersLoading ? '当前群成员（读取中…）' : `当前群成员（${members.length}）`}
          </strong>
          <span className="form-hint">修改分工后点击「保存分工」生效</span>
        </div>

        {membersLoading ? (
          <div className="form-hint" role="status">
            正在读取当前群聊成员与分工…
          </div>
        ) : members.length === 0 ? (
          <div className="form-hint">
            这里会出现这个圆桌的成员与分工。现在还没有成员：从下方「可用角色」里添加至少 2 个，圆桌才能开场。
          </div>
        ) : (
          <div className="stack-sm">
            {members.map((member, index) => {
              const agent = rosterMap.get(member.rosterAgentId);
              const draftRole = roleDrafts[member.rosterAgentId] ?? '';
              const isBusy = busyAgentId === member.rosterAgentId;
              const isDirty = draftRole.trim() !== (member.roleInRoom ?? '').trim();
              const isLead = index === 0;
              const availability = agent !== undefined ? getAgentAvailability(agent, driversModels) : null;
              const unavailable = availability !== null && !availability.available;

              return (
                <div key={member.rosterAgentId} className="member-manage-row">
                  <div className="row-sm min-w-0">
                    <div className="stack-xs min-w-0">
                      <span className="row-xs">
                        <span className="font-semibold truncate">
                          {agent?.displayName ?? member.rosterAgentId}
                        </span>
                        {isLead ? <Badge variant="info">主责 Lead</Badge> : null}
                        {unavailable ? (
                          <Badge variant="danger">{availability.label}</Badge>
                        ) : null}
                      </span>
                      {agent ? (
                        <span className="muted mono text-xs">
                          {adapterDisplayName(agent.adapterId)}
                          {unavailable ? ` · ${availability.detail}` : ''}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <input
                    aria-label={`${agent?.displayName ?? member.rosterAgentId} 群内分工`}
                    className="input"
                    placeholder="群内分工（例如：后端架构）"
                    value={draftRole}
                    disabled={isBusy}
                    onChange={(e) =>
                      setRoleDrafts((prev) => ({
                        ...prev,
                        [member.rosterAgentId]: e.target.value,
                      }))
                    }
                  />
                  <div className="row-xs shrink-0">
                    <Button
                      size="sm"
                      variant={isDirty ? 'primary' : 'default'}
                      disabled={isBusy || !isDirty}
                      loading={isBusy}
                      onClick={() => {
                        void handleSaveRole(member.rosterAgentId);
                      }}
                    >
                      保存分工
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      aria-label={`移除成员 ${agent?.displayName ?? member.rosterAgentId}`}
                      disabled={isBusy}
                      onClick={() => {
                        void handleRemoveMember(member.rosterAgentId);
                      }}
                    >
                      <Trash2 size={14} strokeWidth={1.5} />
                      <span>移除</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="stack-md section-divider" aria-label="可添加的智能体角色">
        <div className="row-between">
          <strong className="text-sm">
            {rosterLoading ? '可添加的角色（读取中…）' : `可添加的角色（${availableAgents.length}）`}
          </strong>
          <span className="form-hint">仅展示已启用角色；当前不可用角色会标注原因并禁止添加</span>
        </div>

        {rosterLoading ? (
          <div className="form-hint" role="status">
            正在读取角色花名册…
          </div>
        ) : rosterAgents.length === 0 ? (
          <div className="form-hint row-wrap">
            <span>花名册里还没有智能体角色，请先前往「设置 → 角色工坊」创建或启用角色。</span>
            <Button
              size="sm"
              variant="ghost"
              data-act="room-members-open-roster"
              onClick={() => {
                onClose();
                openSettings('roster');
              }}
            >
              前往角色工坊
            </Button>
          </div>
        ) : !hasEnabledRosterAgents ? (
          <div className="form-hint row-wrap">
            <span>花名册里没有已启用的智能体角色，请先到「设置 → 角色工坊」启用角色后再添加。</span>
            <Button
              size="sm"
              variant="ghost"
              data-act="room-members-open-roster"
              onClick={() => {
                onClose();
                openSettings('roster');
              }}
            >
              前往角色工坊
            </Button>
          </div>
        ) : availableAgents.length === 0 ? (
          <div className="form-hint">所有已启用的智能体角色均已在此群聊中。</div>
        ) : (
          <div className="stack-sm">
            {availableAgents.map((agent) => {
              const isBusy = busyAgentId === agent.id;
              const availability = getAgentAvailability(agent, driversModels);
              const unavailable = !availability.available;
              return (
                <div key={agent.id} className="member-manage-row">
                  <div className="row-sm min-w-0">
                    <div className="stack-xs min-w-0">
                      <span className="row-xs">
                        <span className="font-semibold truncate">{agent.displayName}</span>
                        {unavailable ? (
                          <Badge variant="danger">{availability.label}</Badge>
                        ) : null}
                      </span>
                      <span className="muted mono text-xs">
                        {adapterDisplayName(agent.adapterId)}
                        {unavailable ? ` · ${availability.detail}` : ''}
                      </span>
                    </div>
                  </div>
                  <input
                    aria-label={`为 ${agent.displayName} 设置初始分工`}
                    className="input"
                    placeholder="初始群内分工（选填）"
                    value={newRoleDrafts[agent.id] ?? ''}
                    disabled={isBusy || unavailable}
                    onChange={(e) =>
                      setNewRoleDrafts((prev) => ({
                        ...prev,
                        [agent.id]: e.target.value,
                      }))
                    }
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    aria-label={`添加成员 ${agent.displayName}`}
                    loading={isBusy}
                    disabled={unavailable}
                    onClick={() => {
                      void handleAddMember(agent.id);
                    }}
                  >
                    <Plus size={14} strokeWidth={1.5} />
                    <span>添加</span>
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </Modal>
  );
}
