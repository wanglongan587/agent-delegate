import type { Channel, DriversModelsResponse, RosterAgent } from '@agent-delegate/contracts';
import { Check, Shuffle, PinOff } from 'lucide-react';
import type { ReactElement } from 'react';
import {
  adapterDisplayName,
  engineAvailabilityLabel,
  getEngineAvailability,
} from '../../shared/lib/engine-availability.js';
import { roleMonogram, trustModeDisplayLabel } from './composer-picker-helpers.js';
import { hasPinnedModel } from './composer-selection.js';

export function ComposerPickerRolesView({
  agents,
  query,
  drivers,
  selected,
  pinned,
  auto,
  group,
  busy,
  onReset,
  onPick,
  channel,
}: {
  readonly agents: readonly RosterAgent[];
  readonly query: string;
  readonly drivers: DriversModelsResponse | null;
  readonly selected: string | undefined;
  readonly pinned: string | null;
  readonly auto: boolean;
  readonly group: string | undefined;
  readonly busy: boolean;
  readonly onReset: () => void;
  readonly onPick: (id: string) => void;
  readonly channel: Channel;
}): ReactElement {
  const term = query.trim().toLowerCase();
  const rows = agents.filter((a) =>
    [a.displayName, a.monogram].some((value) => value?.toLowerCase().includes(term)),
  );
  const fixed = pinned !== null || hasPinnedModel(channel);
  return (
    <>
      {!term && (auto || fixed) && (
        <button
          type="button"
          role="menuitemradio"
          aria-checked={!fixed && !selected}
          className="pop-item composer-role-row"
          disabled={busy}
          onClick={onReset}
          title={group}
        >
          <span className="composer-picker-row-main">
            {fixed ? <PinOff size={16} /> : <Shuffle size={16} />}
            {fixed ? (auto ? '取消固定，恢复自动派工' : '取消固定，恢复默认') : '自动派工'}
          </span>
          {!fixed && !selected && <Check size={15} />}
        </button>
      )}
      <div className="composer-picker-role-list" role="group" aria-label="选择角色">
        {rows.length === 0 && (
          <div className="composer-role-menu__empty">
            {term ? '没有匹配的角色' : '请在角色工坊启用或创建角色'}
          </div>
        )}
        {rows.map((agent) => {
          const engine = drivers?.engines.find((e) => e.adapterId === agent.adapterId);
          const availability = engine && getEngineAvailability(engine);
          const unavailable = availability && !availability.usable;
          const checked = selected === agent.id;
          return (
            <button
              key={agent.id}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              data-candidate
              data-role-id={agent.id}
              className={'pop-item composer-role-row' + (checked ? ' is-selected' : '')}
              disabled={busy || unavailable}
              title={[
                agent.specialtySummary,
                agent.model,
                trustModeDisplayLabel(agent.defaultTrustMode),
              ]
                .filter(Boolean)
                .join(' · ')}
              onClick={() => onPick(agent.id)}
            >
              <span className="composer-picker-row-main">
                <span className="composer-picker-mono" aria-hidden="true">
                  {roleMonogram(agent)}
                </span>
                <span className="composer-role-row__name">{agent.displayName}</span>
              </span>
              <span className="composer-picker-row-tail">
                <span className="composer-role-row__meta">
                  {adapterDisplayName(agent.adapterId)}
                  {unavailable && availability
                    ? ' · ' + engineAvailabilityLabel(availability.reason)
                    : ''}
                </span>
                {checked && <Check size={15} />}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}
