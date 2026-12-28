import type {
  ChannelMember,
  DefaultResponderMode,
  DriversModelsResponse,
  RosterAgent,
} from '@agent-delegate/contracts';
import { Plus, Trash2 } from 'lucide-react';
import type { ReactElement } from 'react';
import { adapterDisplayName, getAgentAvailability } from '../../shared/lib/engine-availability.js';
import { Badge, Button } from '../../shared/ui/index.js';

interface RoomStrategySectionProps {
  readonly membersLoading: boolean;
  readonly members: readonly ChannelMember[];
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly currentMode: DefaultResponderMode;
  readonly currentMemberId: string | null;
  readonly leadName: string | null;
  readonly leadAvailability: ReturnType<typeof getAgentAvailability> | null;
  readonly savingStrategy: boolean;
  readonly onStrategyChange: (mode: DefaultResponderMode, memberId: string | null) => Promise<void>;
}

export function RoomStrategySection({
  membersLoading,
  members,
  rosterMap,
  currentMode,
  currentMemberId,
  leadName,
  leadAvailability,
  savingStrategy,
  onStrategyChange,
}: RoomStrategySectionProps): ReactElement {
  return (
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
                void onStrategyChange('auto', null);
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
                void onStrategyChange(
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
                void onStrategyChange('member', e.target.value);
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
  );
}

interface RoomCurrentMembersSectionProps {
  readonly membersLoading: boolean;
  readonly members: readonly ChannelMember[];
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly driversModels: DriversModelsResponse | null;
  readonly roleDrafts: Readonly<Record<string, string>>;
  readonly busyAgentId: string | null;
  readonly onChangeRoleDraft: (agentId: string, value: string) => void;
  readonly onSaveRole: (agentId: string) => Promise<void>;
  readonly onRemoveMember: (agentId: string) => Promise<void>;
}

export function RoomCurrentMembersSection({
  membersLoading,
  members,
  rosterMap,
  driversModels,
  roleDrafts,
  busyAgentId,
  onChangeRoleDraft,
  onSaveRole,
  onRemoveMember,
}: RoomCurrentMembersSectionProps): ReactElement {
  return (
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
          这里会出现这个圆桌的成员与分工。现在还没有成员：从下方「可用角色」里添加至少 2
          个，圆桌才能开场。
        </div>
      ) : (
        <div className="stack-sm">
          {members.map((member, index) => {
            const agent = rosterMap.get(member.rosterAgentId);
            const draftRole = roleDrafts[member.rosterAgentId] ?? '';
            const isBusy = busyAgentId === member.rosterAgentId;
            const isDirty = draftRole.trim() !== (member.roleInRoom ?? '').trim();
            const isLead = index === 0;
            const availability =
              agent !== undefined ? getAgentAvailability(agent, driversModels) : null;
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
                      {unavailable ? <Badge variant="danger">{availability.label}</Badge> : null}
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
                  onChange={(e) => onChangeRoleDraft(member.rosterAgentId, e.target.value)}
                />
                <div className="row-xs shrink-0">
                  <Button
                    size="sm"
                    variant={isDirty ? 'primary' : 'default'}
                    disabled={isBusy || !isDirty}
                    loading={isBusy}
                    onClick={() => {
                      void onSaveRole(member.rosterAgentId);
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
                      void onRemoveMember(member.rosterAgentId);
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
  );
}

interface RoomAvailableRosterSectionProps {
  readonly rosterLoading: boolean;
  readonly rosterAgents: readonly RosterAgent[];
  readonly hasEnabledRosterAgents: boolean;
  readonly availableAgents: readonly RosterAgent[];
  readonly driversModels: DriversModelsResponse | null;
  readonly newRoleDrafts: Readonly<Record<string, string>>;
  readonly busyAgentId: string | null;
  readonly onOpenRosterStudio: () => void;
  readonly onChangeNewRoleDraft: (agentId: string, value: string) => void;
  readonly onAddMember: (agentId: string) => Promise<void>;
}

export function RoomAvailableRosterSection({
  rosterLoading,
  rosterAgents,
  hasEnabledRosterAgents,
  availableAgents,
  driversModels,
  newRoleDrafts,
  busyAgentId,
  onOpenRosterStudio,
  onChangeNewRoleDraft,
  onAddMember,
}: RoomAvailableRosterSectionProps): ReactElement {
  return (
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
            onClick={onOpenRosterStudio}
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
            onClick={onOpenRosterStudio}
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
                      {unavailable ? <Badge variant="danger">{availability.label}</Badge> : null}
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
                  onChange={(e) => onChangeNewRoleDraft(agent.id, e.target.value)}
                />
                <Button
                  size="sm"
                  variant="primary"
                  aria-label={`添加成员 ${agent.displayName}`}
                  loading={isBusy}
                  disabled={unavailable}
                  onClick={() => {
                    void onAddMember(agent.id);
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
  );
}
