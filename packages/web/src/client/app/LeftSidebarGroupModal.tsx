import type { RosterAgent, Workspace } from '@agent-delegate/contracts';
import { type FormEvent, type ReactElement } from 'react';
import { adapterDisplayName, getAgentAvailability } from '../shared/lib/engine-availability.js';
import { Button, Modal } from '../shared/ui/index.js';

interface AgentAvailabilityEntry {
  readonly agent: RosterAgent;
  readonly availability: ReturnType<typeof getAgentAvailability>;
}

interface LeftSidebarGroupModalProps {
  readonly workspace: Workspace | null;
  readonly groupTitle: string;
  readonly creatingGroup: boolean;
  readonly enabledAgentsCount: number;
  readonly groupAgentAvailability: readonly AgentAvailabilityEntry[];
  readonly availableGroupAgents: readonly AgentAvailabilityEntry[];
  readonly unavailableGroupAgents: readonly AgentAvailabilityEntry[];
  readonly effectiveSelectedGroupAgentIds: readonly string[];
  readonly onGroupTitleChange: (title: string) => void;
  readonly onToggleAgent: (agentId: string) => void;
  readonly onClose: () => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export function LeftSidebarGroupModal({
  workspace,
  groupTitle,
  creatingGroup,
  enabledAgentsCount,
  groupAgentAvailability,
  availableGroupAgents,
  unavailableGroupAgents,
  effectiveSelectedGroupAgentIds,
  onGroupTitleChange,
  onToggleAgent,
  onClose,
  onSubmit,
}: LeftSidebarGroupModalProps): ReactElement {
  return (
    <Modal
      open={workspace !== null}
      onClose={() => {
        if (!creatingGroup) {
          onClose();
        }
      }}
      title="新建群聊"
      subtitle={workspace ? `工作空间：${workspace.name}` : undefined}
      maxWidth={440}
      footer={
        <>
          <Button variant="ghost" disabled={creatingGroup} onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            form="sidebar-create-group-form"
            variant="primary"
            loading={creatingGroup}
            disabled={creatingGroup || effectiveSelectedGroupAgentIds.length < 2}
          >
            创建群聊（{effectiveSelectedGroupAgentIds.length}）
          </Button>
        </>
      }
    >
      <form
        id="sidebar-create-group-form"
        className="stack-md"
        onSubmit={onSubmit}
      >
        <div className="field">
          <label htmlFor="new-group-title-input">群聊名称</label>
          <input
            id="new-group-title-input"
            className="input"
            value={groupTitle}
            onChange={(e) => onGroupTitleChange(e.target.value)}
            placeholder="群聊"
            disabled={creatingGroup}
          />
        </div>

        <div className="field">
          <label>选择群成员（至少 2 位，首位为默认 Lead）</label>
          {enabledAgentsCount < 2 ? (
            <div className="form-hint">
              当前已启用的智能体角色不足 2 位，请先在「设置 → 角色工坊」中添加并启用角色。
            </div>
          ) : (
            <>
              {unavailableGroupAgents.length > 0 ? (
                <div className="form-hint" role="status" data-group-availability-warning="true">
                  当前不可用（创建后发言会被自动跳过，已禁止勾选）：
                  {unavailableGroupAgents
                    .map((entry) => `${entry.agent.displayName}（${entry.availability.label}）`)
                    .join('、')}
                </div>
              ) : null}
              {availableGroupAgents.length < 2 ? (
                <div className="form-hint" role="status">
                  当前可用角色不足 2 位（{availableGroupAgents.length}/2）。请先到「设置 → 引擎」检查登录状态或切换可用引擎。
                </div>
              ) : null}
              <div className="stack-xs">
                {groupAgentAvailability.map(({ agent, availability }) => {
                  const unavailable = !availability.available;
                  const checked = !unavailable && effectiveSelectedGroupAgentIds.includes(agent.id);
                  return (
                    <label key={agent.id} className="check-row" aria-disabled={unavailable}>
                      <span className="row-sm min-w-0">
                        <input
                          type="checkbox"
                          className="matrix-check"
                          checked={checked}
                          disabled={creatingGroup || unavailable}
                          onChange={() => {
                            if (!unavailable) {
                              onToggleAgent(agent.id);
                            }
                          }}
                        />
                        <span className="font-semibold truncate">{agent.displayName}</span>
                        {unavailable ? <span className="chip">{availability.label}</span> : null}
                      </span>
                      <span className="muted text-xs">
                        {adapterDisplayName(agent.adapterId)}
                        {unavailable ? ` · ${availability.detail}` : ''}
                      </span>
                    </label>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </form>
    </Modal>
  );
}
