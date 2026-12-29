import type {
  AdapterId,
  Channel,
  DriversModelsResponse,
  RosterAgent,
  UpdateChannelRequest,
} from '@agent-delegate/contracts';
import { EngineBrandIcon } from '../../shared/ui/index.js';
import { Check } from 'lucide-react';
import type { ReactElement } from 'react';
import {
  adapterDisplayName,
  defaultModelForEngine,
  getEngineAvailability,
} from '../../shared/lib/engine-availability.js';
import { computeSharedProviderPrefix, formatModelRowDisplay } from './composer-picker-helpers.js';
import { clearModel, type Selection } from './composer-selection.js';

export function ComposerPickerModelList({
  query,
  auto,
  custom,
  drivers,
  role,
  adapterId,
  channel,
  choice,
  busy,
  onChange,
  onSave,
}: {
  readonly query: string;
  readonly auto: boolean;
  readonly custom: boolean;
  readonly drivers: DriversModelsResponse | null;
  readonly role: RosterAgent | undefined;
  readonly adapterId: AdapterId | null;
  readonly channel: Channel;
  readonly choice: Selection;
  readonly busy: boolean;
  readonly onChange: (choice: Selection) => void;
  readonly onSave: (patch: UpdateChannelRequest) => Promise<boolean>;
}): ReactElement {
  const text = query.trim(),
    term = text.toLowerCase();
  const selected = choice.model?.id ?? channel.sessionModelOverride;
  const candidates = (drivers?.engines ?? [])
    .filter((e) => getEngineAvailability(e).usable)
    .flatMap((engine) => {
      const adapter = engine.adapterId;
      const engineName = adapterDisplayName(adapter);
      const ids = new Set(engine.models);
      const fallback = defaultModelForEngine(engine);
      if (fallback) ids.add(fallback);
      if (role?.adapterId === adapter && role.model) ids.add(role.model);
      if (adapter === adapterId && selected) ids.add(selected);
      const prefix = computeSharedProviderPrefix([...ids]);
      const matches = custom
        ? text && engine.supportsManualModel !== false
          ? [text]
          : []
        : [...ids].filter((id) => [engineName, id].some((v) => v.toLowerCase().includes(term)));
      return matches.map((id) => ({
        id,
        adapter,
        engineName,
        ...formatModelRowDisplay(id, prefix),
      }));
    });
  const follow = async () => {
    if (
      (channel.sessionAdapterOverride ||
        channel.sessionModelOverride ||
        channel.sessionEffortOverride) &&
      !(await onSave(clearModel))
    )
      return;
    onChange(choice.role ? { role: choice.role } : {});
  };
  return (
    <div className="composer-model-list composer-picker-list" role="group" aria-label="选择模型">
      {!custom && !term && (
        <button
          type="button"
          role="menuitemradio"
          className="pop-item composer-model-item"
          aria-checked={!selected}
          disabled={busy}
          onClick={() => void follow()}
        >
          {auto ? '自动选择模型' : '跟随角色默认'}
          {!selected && <Check size={15} />}
        </button>
      )}
      {candidates.map(({ id, adapter, engineName, primary, routeMeta }) => {
        const checked = id === selected && adapter === adapterId;
        return (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            key={adapter + ':' + id}
            data-adapter-id={adapter}
            data-candidate
            data-model-id={id}
            data-custom-model={custom ? id : undefined}
            title={id + ' · ' + engineName}
            disabled={busy}
            className={'pop-item composer-model-item' + (checked ? ' is-selected' : '')}
            onClick={() =>
              onChange({
                ...(choice.role ? { role: choice.role } : {}),
                model: { adapterId: adapter, id },
              })
            }
          >
            <span className="composer-model-item__main">
              <span className="composer-model-item__name">{custom ? id : primary}</span>
              {routeMeta && !custom && (
                <span className="composer-model-item__meta">{routeMeta}</span>
              )}
            </span>
            <span className="composer-picker-row-tail">
              {custom && <EngineBrandIcon adapterId={adapter} size={14} />}
              <span className="composer-picker-row-meta">{engineName}</span>
              {checked && <Check size={15} />}
            </span>
          </button>
        );
      })}
      {!candidates.length && (
        <div className="composer-role-menu__empty">
          {custom && !term
            ? '输入模型 ID 后选择执行引擎'
            : term
              ? '没有匹配的可用模型'
              : '暂无可用模型'}
        </div>
      )}
    </div>
  );
}
