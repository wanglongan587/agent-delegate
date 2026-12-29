import type { RosterAgent, UpdateChannelRequest } from '@agent-delegate/contracts';
import { X } from 'lucide-react';
import type { ReactElement } from 'react';
import { shortModelLabel } from '../../shared/lib/composer-parser.js';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { effortDisplayLabel } from './composer-picker-helpers.js';
import type { Selection } from './composer-selection.js';

export function ComposerSelectionTags({
  choice,
  roster,
  busy,
  onChange,
  onSave,
  error,
}: {
  readonly choice: Selection;
  readonly roster: readonly RosterAgent[];
  readonly busy: boolean;
  readonly error: string | null;
  readonly onChange: (next: Selection) => void;
  readonly onSave: (patch: UpdateChannelRequest) => Promise<boolean>;
}): ReactElement {
  const { role, model, effort } = choice;
  const agent = roster.find((a) => a.id === role);
  const tag = (
    type: string,
    label: string,
    title: string,
    remaining: Selection,
    patch: UpdateChannelRequest,
  ) => (
    <span className="composer-turn-tag">
      <span title={title}>{label}</span>
      <small>仅本次</small>
      <button
        type="button"
        aria-label={'固定' + type}
        disabled={busy}
        onClick={async () => {
          if (await onSave(patch)) onChange(remaining);
        }}
      >
        固定
      </button>
      <button
        type="button"
        disabled={busy}
        aria-label={'取消本次' + type}
        onClick={() => onChange(remaining)}
      >
        <X size={14} />
      </button>
    </span>
  );
  const rest: Selection = role ? { role } : {};
  return (
    <>
      {agent &&
        tag(
          '角色',
          agent.displayName,
          agent.displayName,
          { ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
          { defaultRoleId: agent.id },
        )}
      {model
        ? tag(
            '模型',
            [shortModelLabel(model.id), effortDisplayLabel(effort)].filter(Boolean).join(' · '),
            model.id + ' · ' + adapterDisplayName(model.adapterId),
            rest,
            {
              sessionAdapterOverride: model.adapterId,
              sessionModelOverride: model.id,
              sessionEffortOverride: effort ?? null,
            },
          )
        : effort
          ? tag('推理强度', '推理强度 · ' + effortDisplayLabel(effort), '推理强度', rest, {
              sessionEffortOverride: effort,
            })
          : null}
      {error && (
        <span className="composer-picker-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
