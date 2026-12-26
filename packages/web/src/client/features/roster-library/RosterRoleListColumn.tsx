import {
  type AdapterId,
  getEngineAvailability,
  type ModelProbeEngineEntry,
  type RosterAgent,
} from '@agent-delegate/contracts';
import type { ReactElement, RefObject } from 'react';
import { engineAvailabilityLabel } from '../../shared/lib/engine-availability.js';
import { engineDisplayName } from '../../shared/lib/engine-consequences.js';
import { Badge } from '../../shared/ui/index.js';

interface RosterRoleListColumnProps {
  readonly listScrollerRef: RefObject<HTMLDivElement | null>;
  readonly rosterAgents: readonly RosterAgent[];
  readonly creatingRoster: boolean;
  readonly selectedAgent: RosterAgent | null;
  readonly engineProbeByAdapter: ReadonlyMap<AdapterId, ModelProbeEngineEntry>;
  readonly onSelectRoleRow: (agentId: string) => void;
}

export function RosterRoleListColumn({
  listScrollerRef,
  rosterAgents,
  creatingRoster,
  selectedAgent,
  engineProbeByAdapter,
  onSelectRoleRow,
}: RosterRoleListColumnProps): ReactElement {
  return (
    <div className="list-column roster-list-column" aria-label="角色列表">
      <div ref={listScrollerRef} className="scroller roster-list-scroller" style={{ flex: 1 }}>
        {rosterAgents.length === 0 ? (
          <div className="muted text-base" style={{ padding: '24px 16px' }}>
            当前角色列表为空，点击右上角「新建角色」创建智能体。
          </div>
        ) : (
          rosterAgents.map((agent) => {
            const isActive = !creatingRoster && selectedAgent?.id === agent.id;
            const probe = engineProbeByAdapter.get(agent.adapterId);
            const avail = probe !== undefined ? getEngineAvailability(probe) : null;
            const engineWarn =
              avail !== null && !avail.usable
                ? `引擎异常：${engineAvailabilityLabel(avail.reason)}`
                : null;
            const skillCount = (agent.skillIds ?? []).length;
            const primaryMeta = [
              engineDisplayName(agent.adapterId),
              agent.model ?? '引擎默认',
            ].join(' · ');
            const fullTitle = [
              primaryMeta,
              ...(agent.reasoningEffort ? [agent.reasoningEffort] : []),
              ...(skillCount > 0 ? [`${skillCount} 项技能`] : []),
            ].join(' · ');
            return (
              <button
                key={agent.id}
                type="button"
                data-agent-id={agent.id}
                aria-current={isActive ? 'true' : undefined}
                className={`session-row roster-role-row${isActive ? ' is-active' : ''}`}
                onClick={() => onSelectRoleRow(agent.id)}
              >
                <div className="v6-roster-row-body">
                  <span className="desk-mono-badge" aria-hidden="true">
                    {(agent.monogram ?? agent.displayName.slice(0, 2)).toUpperCase()}
                  </span>
                  <div className="min-w-0 grow">
                    <div className="flex-between">
                      <strong className="roster-role-row__name truncate">
                        {agent.displayName}
                      </strong>
                      {!agent.enabled ? <Badge>已禁用</Badge> : null}
                    </div>
                    <div className="roster-role-row__meta" title={fullTitle}>
                      {primaryMeta}
                    </div>
                    {engineWarn !== null ? (
                      <div className="roster-role-row__warn" role="status">
                        {engineWarn}
                      </div>
                    ) : null}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
