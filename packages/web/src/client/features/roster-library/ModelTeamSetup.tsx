import {
  getEngineAvailability,
  supportsPlannerMcp,
  type TaskRoutingGroup,
  type SaveRoutingTeamRequest,
  type ActiveRoutingGroupResponse,
  type AdapterId,
} from '@agent-delegate/contracts';
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
import {
  adapterDisplayName,
  presentExecutionFailure,
} from '../../shared/lib/engine-availability.js';
import { Button } from '../../shared/ui/index.js';

interface Option {
  adapterId: AdapterId;
  model: string | null;
}
const sourceKey = (o: Option) => JSON.stringify([o.adapterId, o.model]);
const label = (o: Option) =>
  adapterDisplayName(o.adapterId) +
  ' · ' +
  (o.model ?? '引擎默认') +
  (o.model?.includes('group/') ? '（由上游选择）' : '');
type Chain = string[];
type Duty = 'lead' | 'execute' | 'review' | 'test' | 'design';

export function ModelTeamSetup({
  workspaceId,
  group,
  onSaved,
  create = false,
  scenario,
  onDirtyChange,
  snapshot,
}: {
  workspaceId: string | null;
  group: TaskRoutingGroup | null;
  onSaved: () => void;
  snapshot?: ActiveRoutingGroupResponse | null;
  create?: boolean;
  scenario?: string;
  onDirtyChange?: (dirty: boolean) => void;
}): ReactElement {
  const {
    pushNotification,
    loadDriversModels,
    doctorReport,
    driversModels,
    rosterAgents,
    saveRoutingTeam,
    changeRoutingSelection,
    activeRoutingGroupByScope,
  } = useAppStore();
  const channels = useChatStore((s) =>
    workspaceId ? s.channelsByWorkspace[workspaceId] : undefined,
  );
  const messages = useChatStore((s) => s.messagesByChannel);
  const denied = useMemo(() => {
    // A catalog entry only says the engine advertises a model. Keep the last observed result per exact source.
    const latest = new Map<string, { id: number; denied: boolean }>();
    for (const ch of channels ?? [])
      for (const m of messages[ch.id] ?? []) {
        const r = m.metadata.routingReceipt;
        if (!r || m.metadata.offstage || (m.senderType !== 'system' && m.senderType !== 'agent'))
          continue;
        const key = sourceKey({ adapterId: r.selectedAdapterId, model: r.selectedModel });
        if ((latest.get(key)?.id ?? 0) >= m.id) continue;
        if (m.senderType === 'agent' && !m.metadata.toolOnlyTurn)
          latest.set(key, { id: m.id, denied: false });
        else if (
          m.senderType === 'system' &&
          presentExecutionFailure(m.content, r.selectedAdapterId, m.metadata.failureReason)
            .category === 'model_access'
        )
          latest.set(key, { id: m.id, denied: true });
      }
    return new Set([...latest].filter(([, result]) => result.denied).map(([key]) => key));
  }, [channels, messages]);
  const sources = new Map<string, Option>();
  function add(o: Option) {
    sources.set(sourceKey(o), o);
  }
  for (const e of driversModels?.engines ?? []) {
    if (!getEngineAvailability(e).usable) continue;
    for (const model of e.models?.length ? e.models : [null])
      add({ adapterId: e.adapterId, model });
  }
  for (const a of rosterAgents) {
    const status =
      driversModels?.engines?.find((e) => e.adapterId === a.adapterId) ??
      doctorReport?.adapters?.find((e) => e.adapterId === a.adapterId);
    if (a.enabled && status && getEngineAvailability(status).usable)
      add({ adapterId: a.adapterId, model: a.model ?? null });
  }
  const choices = [...sources.values()];
  const leaders = choices.filter((o) => supportsPlannerMcp(o.adapterId, doctorReport));
  const first = (opts: Option[], patterns: RegExp[]) => {
    const allowed = opts.filter((o) => !denied.has(sourceKey(o)));
    const specific = allowed.filter((o) => !o.model?.includes('group/'));
    for (const pattern of patterns) {
      const matches = specific.filter((o) => pattern.test(o.adapterId + ' ' + (o.model ?? '')));
      const preferred =
        matches.find((o) =>
          driversModels?.engines?.some(
            (e) => e.adapterId === o.adapterId && e.defaultModel === o.model,
          ),
        ) ?? matches[0];
      if (preferred) return sourceKey(preferred);
    }
    const fallback = specific[0] ?? allowed[0];
    return fallback ? sourceKey(fallback) : '';
  };
  const [query, setQuery] = useState('');
  const tokens = query.toLowerCase().trim().split(/\s+/);
  const matchesSearch = (o: Option) =>
    tokens.every((t) =>
      engineNames.has(t)
        ? t === o.adapterId || t === adapterDisplayName(o.adapterId).toLowerCase()
        : (o.adapterId + ' ' + label(o)).toLowerCase().includes(t),
    );
  const engineNames = new Set(
    choices.flatMap((o) => [o.adapterId, adapterDisplayName(o.adapterId).toLowerCase()]),
  );
  const [refreshing, setRefreshing] = useState(false);
  async function refresh() {
    setRefreshing(true);
    setError('');
    try {
      await loadDriversModels(true);
    } catch {
      setError('重新检测失败，请检查引擎设置。');
    } finally {
      setRefreshing(false);
    }
  }
  const [draft, setDraft] = useState<Partial<Record<Duty, Chain>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const entry =
    snapshot === undefined ? activeRoutingGroupByScope[workspaceId ?? '__global__'] : snapshot;
  const initialName = create ? '新分工方案' : (group?.name ?? '日常开发');
  const [name, setName] = useState(initialName);
  const saved = (ids: string[] | undefined, fallback: string): Chain => {
    const keys =
      ids?.map((id) => {
        const source =
          group?.classifierConfig.sources?.find((o) => o.roleId === id) ??
          rosterAgents.find((a) => a.id === id);
        return source
          ? sourceKey({ adapterId: source.adapterId, model: source.model ?? null })
          : 'unavailable:' + id;
      }) ?? [];
    if (!keys.length) keys.push(fallback);
    if (keys.length === 1) keys.push('');
    return keys;
  };
  const rule = (id: string) => group?.rules.find((r) => r.id === id)?.targetRoleIds;
  const savedLead = saved(
    group ? [group.mainPlannerRoleId, ...group.fallbackPlannerRoleIds] : undefined,
    first(leaders, [/^codex /i, /^antigravity /i, /opus/i]),
  );
  const savedExecution = saved(
    rule('team_execute') ?? group?.candidateRolePoolIds,
    first(choices, [
      /^pi .*deepseek.*flash/i,
      /^opencode .*deepseek.*flash/i,
      /^pi .*glm/i,
      /deepseek|glm|flash|\bmini\b/i,
      /^(pi|opencode) /i,
    ]),
  );
  const lead = draft.lead ?? savedLead;
  const execute = draft.execute ?? savedExecution;
  const primary = sources.get(execute[0] ?? '');
  const isolated =
    !!primary?.model && (primary.adapterId === 'pi' || primary.adapterId === 'claude-code');
  const savedPrimary = group?.classifierConfig.sources?.find(
    (s) => s.roleId === (rule('team_execute') ?? group?.candidateRolePoolIds)?.[0],
  );
  const previouslyAllowed =
    !create &&
    savedPrimary?.billing === 'subscription' &&
    savedPrimary.purposes?.includes('classification') === true;
  const [consent, setConsent] = useState<string | null>(
    previouslyAllowed ? (savedExecution[0] ?? null) : null,
  );
  const classifyWithSubscription = isolated && consent === execute[0];
  const secondary = (d: Duty, parent: Chain): Chain => {
    if (draft[d]) return draft[d];
    const previousParent = d === 'test' ? savedExecution : savedLead;
    const ids = rule('team_' + d);
    if (!ids) return parent;
    const previous = saved(ids, previousParent[0] ?? '');
    return previous.length === previousParent.length &&
      previous.every((k, i) => k === previousParent[i])
      ? parent
      : previous;
  };
  const review = secondary('review', lead),
    design = secondary('design', lead),
    test = secondary('test', execute);
  const savedLabel = (value: string) => {
    const source = group?.classifierConfig?.sources?.find((o) => sourceKey(o) === value);
    return source ? label(source) : '原模型';
  };
  const customRule = group?.rules.find((r) => r.id === scenario);
  const scenarioDuty: Duty =
    scenario === 'team_plan'
      ? 'lead'
      : scenario === 'team_test'
        ? 'test'
        : scenario === 'team_design'
          ? 'design'
          : scenario === 'team_review'
            ? 'review'
            : 'execute';
  const scenarioKeys = draft[scenarioDuty] ?? saved(customRule?.targetRoleIds, '');
  function issue(title: string, keys: Chain, options = choices) {
    if (!keys[0]) return title + '需要选择首选模型';
    if (new Set(keys.filter(Boolean)).size !== keys.filter(Boolean).length)
      return title + '的备选重复';
    const missing = keys.find((k) => k && !options.some((o) => sourceKey(o) === k));
    return missing ? title + '的 ' + savedLabel(missing) + ' 暂不可用' : null;
  }
  const problem = customRule
    ? issue(customRule.name, scenarioKeys, scenarioDuty === 'lead' ? leaders : choices)
    : (issue('主规划', lead, leaders) ??
      issue('开发', execute) ??
      issue('方案与诊断', design) ??
      issue('独立复核', review) ??
      issue('测试', test));
  const differs = (a: Chain, b: Chain) =>
    a.filter(Boolean).join('\n') !== b.filter(Boolean).join('\n');
  const overrides = [
    ['方案与诊断', design, lead],
    ['独立复核', review, lead],
    ['测试', test, execute],
  ] as const;
  const custom = overrides.filter(([, pair, base]) => differs(pair, base));
  const knownDenied = [
    ...new Set([lead, execute, design, review, test].flat().filter((key) => denied.has(key))),
  ];
  const unchanged =
    previouslyAllowed === classifyWithSubscription &&
    !scenario &&
    !create &&
    name === initialName &&
    !!group?.classifierConfig.sources &&
    !differs(lead, savedLead) &&
    !differs(execute, savedExecution) &&
    !differs(design, saved(rule('team_design'), savedLead[0] ?? '')) &&
    !differs(review, saved(rule('team_review'), savedLead[0] ?? '')) &&
    !differs(test, saved(rule('team_test'), savedExecution[0] ?? ''));
  const valid = !problem && !refreshing && !unchanged && name.trim().length > 0;
  const dirty =
    previouslyAllowed !== classifyWithSubscription ||
    create ||
    name !== initialName ||
    (!unchanged && Object.keys(draft).length > 0);
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [onDirtyChange, dirty]);
  const row = (id: Duty, title: string, pair: Chain, options = choices) => (
    <div className="routing-planner-row" key={id}>
      <strong className="routing-meta-label">{title}</strong>
      {pair.map((value, i) => (
        <select
          key={i}
          aria-label={title + (i ? '备选' + (i > 1 ? i : '') : '首选')}
          className="filter-select"
          style={{ flex: '1 1 180px', minWidth: 0 }}
          value={value}
          title={sources.has(value) ? label(sources.get(value)!) : undefined}
          disabled={busy}
          onChange={(e) => {
            const selection = e.currentTarget.value;
            if (id === 'execute' && i === 0) setConsent(null);
            setDraft((prev) => {
              const copy = { ...prev };

              const next: Chain = [...pair];
              next[i] = selection;
              if (!i) for (let j = 1; j < next.length; j++) if (next[j] === selection) next[j] = '';
              copy[id] = next;
              return copy;
            });
          }}
        >
          <option value="">{i ? '不设备选' : '选择可用模型'}</option>
          {value && !options.some((o) => sourceKey(o) === value) && (
            <option disabled value={value}>
              {savedLabel(value)} · 暂不可用
            </option>
          )}
          {options
            .filter((o) => sourceKey(o) === value || matchesSearch(o))
            .map((o) => (
              <option
                key={sourceKey(o)}
                disabled={value !== sourceKey(o) && pair.includes(sourceKey(o))}
                value={sourceKey(o)}
              >
                {i ? '备选' : '首选'} · {denied.has(sourceKey(o)) ? '上次无权调用 · ' : ''}
                {label(o)}
              </option>
            ))}
        </select>
      ))}
      {pair.every(Boolean) && pair.length < 100 && (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => setDraft({ ...draft, [id]: [...pair, ''] })}
        >
          添加备选
        </Button>
      )}
    </div>
  );
  async function save() {
    if (busy || !valid) return;
    setBusy(true);
    setError('');
    try {
      const expectedRevision = entry?.persisted ? entry.group.revision : (group?.revision ?? 0);
      const expectedVersion = entry?.library?.version ?? 0;
      const chain = (keys: Chain) => keys.filter(Boolean).map((k) => sources.get(k)!);
      if (scenario && workspaceId) {
        await changeRoutingSelection({
          action: 'override',
          workspaceId,
          ruleId: scenario,
          sources: chain(scenarioKeys),
          expectedRevision,
          expectedVersion,
        });
      } else {
        const body: SaveRoutingTeamRequest = {
          workspaceId,
          name: name.trim(),
          expectedRevision,
          expectedVersion,
          ...(create ? { create: true } : group ? { groupId: group.id } : {}),
          classifyWithSubscription,
          lead: chain(lead),
          execute: chain(execute),
          design: chain(design),
          review: chain(review),
          test: chain(test),
        };
        await saveRoutingTeam(body);
      }
      onDirtyChange?.(false);
      pushNotification(
        'success',
        '模型分工已保存',
        (workspaceId ? '当前工作区' : '全局') + ' · 后续派工使用新分工，当前步骤不重派。',
      );
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存分工失败');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="team-quick-card model-team-setup">
      {!scenario && (group || create) && (
        <label>
          方案名称{' '}
          <input
            className="filter-select"
            aria-label="方案名称"
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
          />
        </label>
      )}
      {choices.length > 12 && (
        <div className="routing-planner-row">
          <input
            type="search"
            className="filter-select"
            style={{ flex: '1 1 180px', minWidth: 0 }}
            aria-label="筛选引擎与模型"
            placeholder="搜索引擎或模型，如 Pi DeepSeek"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
          <span className="muted" role="status">
            {query.trim()
              ? '匹配 ' + choices.filter(matchesSearch).length + ' 项，保留当前选择'
              : choices.length + ' 个已发现选项'}
          </span>
        </div>
      )}
      {customRule ? (
        row(
          scenarioDuty,
          customRule.name,
          scenarioKeys,
          scenarioDuty === 'lead' ? leaders : choices,
        )
      ) : (
        <>
          {row('lead', '设计、诊断、复核', lead, leaders)}
          {row('execute', '开发、测试、快修', execute)}
          {custom.length > 0 && (
            <div className="model-team-assignments" aria-label="单独调整的职责">
              {custom.map(([title, pair]) => (
                <div key={title}>
                  <strong>{title}</strong>
                  <span>
                    {pair
                      .filter(Boolean)
                      .map((k) => (sources.has(k) ? label(sources.get(k)!) : savedLabel(k)))
                      .join(' → ')}
                  </span>
                </div>
              ))}
            </div>
          )}
          <details>
            <summary>按职责调整{problem ? ' · 检查分工' : ''}</summary>
            {row('design', '方案与诊断', design)}
            {row('review', '独立复核', review)}
            {row('test', '测试', test)}
            <label className="routing-planner-row">
              <input
                type="checkbox"
                checked={classifyWithSubscription}
                disabled={!isolated || busy}
                onChange={(e) => setConsent(e.currentTarget.checked ? (execute[0] ?? null) : null)}
              />
              允许经济组首选用已确认订阅判断任务归属
            </label>
            <p className="assets-sub">
              任务线索明确时在本机判断。仅在归属不明时向所选模型发送本次要求和同一对话的少量脱敏摘要。只有
              Pi 与 Claude Code 可隔离运行。
            </p>
          </details>
        </>
      )}
      <div className="routing-planner-row">
        <Button
          size="sm"
          variant="primary"
          disabled={!valid || busy}
          loading={busy}
          onClick={() => void save()}
        >
          {scenario
            ? '仅为本项目保存'
            : create
              ? '保存为新方案'
              : unchanged && !problem
                ? '分工已生效'
                : '确认分工'}
        </Button>
        <span className="muted">
          {problem
            ? problem
            : (workspaceId ? '当前工作区' : '全局') + ' · 仅在所选备选内切换，全部不可用时等待。'}
        </span>
      </div>
      {knownDenied.map((k) => (
        <div key={k} className="routing-hint-bar" role="status">
          {sources.has(k) ? label(sources.get(k)!) : savedLabel(k)}{' '}
          上次被模型服务拒绝。请确认该渠道的调用权限，或选择同一引擎下已授权的渠道。不会自动改选。
        </div>
      ))}
      {problem && (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || refreshing}
          loading={refreshing}
          onClick={() => void refresh()}
        >
          重新检测引擎
        </Button>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
