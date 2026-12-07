import type { ChannelMember, RosterAgent } from '@agent-delegate/shared';
import { Plus, Trash2 } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { Badge, Button, Modal } from '../ui/index.js';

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
  const pushNotification = useAppStore((s) => s.pushNotification);
  const channelMembers = useChatStore((s) => s.channelMembers);
  const addChannelMember = useChatStore((s) => s.addChannelMember);
  const updateChannelMember = useChatStore((s) => s.updateChannelMember);
  const removeChannelMember = useChatStore((s) => s.removeChannelMember);

  const members: readonly ChannelMember[] =
    channelId !== null ? (channelMembers[channelId] ?? []) : [];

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

  const [roleDrafts, setRoleDrafts] = useState<Readonly<Record<string, string>>>({});
  const [newRoleDrafts, setNewRoleDrafts] = useState<Readonly<Record<string, string>>>({});
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const nextDrafts: Record<string, string> = {};
    for (const member of members) {
      nextDrafts[member.rosterAgentId] = member.roleInRoom ?? '';
    }
    setRoleDrafts(nextDrafts);
    setNewRoleDrafts({});
    setError(null);
    setBusyAgentId(null);
  }, [open, channelId, members]);

  async function handleSaveRole(agentId: string): Promise<void> {
    if (channelId === null) {
      return;
    }
    setBusyAgentId(agentId);
    setError(null);
    try {
      const nextRole = (roleDrafts[agentId] ?? '').trim();
      await updateChannelMember(channelId, agentId, {
        roleInRoom: nextRole.length > 0 ? nextRole : null,
      });
      pushNotification('success', '成员分工已更新', '房间内角色分工已实时生效。');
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
    try {
      await removeChannelMember(channelId, agentId);
      pushNotification('info', '已移除房间成员', '成员已从当前群聊房间移出。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除成员失败。');
    } finally {
      setBusyAgentId(null);
    }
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
      pushNotification('success', '已添加房间成员', '新成员已加入当前群聊房间。');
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
      title={`房间成员管理 · # ${channelTitle}`}
      subtitle="实时增删群聊成员，或调整每位成员在本房间内的具体分工职责。"
      maxWidth={680}
      footer={
        <Button variant="primary" onClick={onClose}>
          完成
        </Button>
      }
    >
      {error !== null ? (
        <div role="alert" className="form-error">
          {error}
        </div>
      ) : null}

      <section className="stack-md" aria-label="当前房间成员">
        <div className="row-between">
          <strong className="text-sm">当前房间成员（{members.length}）</strong>
          <span className="form-hint">修改分工后点击「保存分工」即刻生效</span>
        </div>

        {members.length === 0 ? (
          <div className="form-hint">当前房间暂无成员，请从下方可用角色中添加。</div>
        ) : (
          <div className="stack-sm">
            {members.map((member) => {
              const agent = rosterMap.get(member.rosterAgentId);
              const draftRole = roleDrafts[member.rosterAgentId] ?? '';
              const isBusy = busyAgentId === member.rosterAgentId;
              const isDirty = draftRole.trim() !== (member.roleInRoom ?? '').trim();

              return (
                <div key={member.rosterAgentId} className="member-manage-row">
                  <div className="row-sm min-w-0">
                    <span className="monogram monogram--specialist monogram--sm">
                      {agent?.monogram ?? agent?.displayName.slice(0, 2).toUpperCase() ?? 'AG'}
                    </span>
                    <div className="stack-xs min-w-0">
                      <span className="font-semibold truncate">
                        {agent?.displayName ?? member.rosterAgentId}
                      </span>
                      {agent ? <Badge adapterId={agent.adapterId}>{agent.adapterId}</Badge> : null}
                    </div>
                  </div>
                  <input
                    aria-label={`${agent?.displayName ?? member.rosterAgentId} 房内分工`}
                    className="input"
                    placeholder="房内分工（例如：安全审查官）"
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

      <section className="stack-md section-divider" aria-label="可添加的花名册角色">
        <div className="row-between">
          <strong className="text-sm">可添加的角色（{availableAgents.length}）</strong>
          <span className="form-hint">仅展示已启用的花名册角色</span>
        </div>

        {availableAgents.length === 0 ? (
          <div className="form-hint">所有已启用的花名册角色均已在此房间中。</div>
        ) : (
          <div className="stack-sm">
            {availableAgents.map((agent) => {
              const isBusy = busyAgentId === agent.id;
              return (
                <div key={agent.id} className="member-manage-row">
                  <div className="row-sm min-w-0">
                    <span className="monogram monogram--specialist monogram--sm">
                      {agent.monogram ?? agent.displayName.slice(0, 2).toUpperCase()}
                    </span>
                    <div className="stack-xs min-w-0">
                      <span className="font-semibold truncate">{agent.displayName}</span>
                      <Badge adapterId={agent.adapterId}>{agent.adapterId}</Badge>
                    </div>
                  </div>
                  <input
                    aria-label={`为 ${agent.displayName} 设置初始分工`}
                    className="input"
                    placeholder="初始房内分工（选填）"
                    value={newRoleDrafts[agent.id] ?? ''}
                    disabled={isBusy}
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
