import {
  getEngineAvailability,
  supportsPlannerMcp,
  type TaskRoutingGroup,
  type TaskRoutingRule,
  type RosterAgent,
  type AdapterId,
} from '@agent-delegate/contracts';
import { useMemo, useState, type ReactElement } from 'react';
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
type Chain = [string, string];
type Duty = 'lead' | 'execute' | 'review' | 'test' | 'design';

export function ModelTeamSetup({
  workspaceId,
  group,
  onSaved,
}: {
  workspaceId: string | null;
  group: TaskRoutingGroup | null;
  onSaved: () => void;
}): ReactElement {
  const {
    pushNotification,
    loadDriversModels,
    doctorReport,
    driversModels,
    rosterAgents,
    createRosterAgent,
    saveActiveRoutingGroup,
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
  const saved = (ids: string[] | undefined, fallback: string): Chain => {
    const keys = ids
      ?.map((id) => group?.classifierConfig?.sources?.find((o) => o.roleId === id))
      .filter((o) => o !== undefined)
      .map(sourceKey);
    return [keys?.[0] ?? fallback, keys?.[1] ?? ''];
  };
  const rule = (id: string) => group?.rules.find((r) => r.id === id)?.targetRoleIds;
  const savedLead = saved(
    group ? [group.mainPlannerRoleId, ...group.fallbackPlannerRoleIds] : undefined,
    first(leaders, [/^codex /i, /^antigravity /i, /opus/i]),
  );
  const savedExecution = saved(
    group?.candidateRolePoolIds,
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
  const secondary = (d: Duty, parent: Chain): Chain => {
    if (draft[d]) return draft[d];
    const previousParent = d === 'test' ? savedExecution : savedLead;
    const ids = rule('team_' + d);
    if (!ids) return parent;
    const previous = saved(ids, previousParent[0]);
    return previous.every((k, i) => k === previousParent[i]) ? parent : previous;
  };
  const review = secondary('review', lead),
    design = secondary('design', lead),
    test = secondary('test', execute);
  const savedLabel = (value: string) => {
    const source = group?.classifierConfig?.sources?.find((o) => sourceKey(o) === value);
    return source ? label(source) : '原模型';
  };
  function issue(title: string, [a, b]: Chain, options = choices) {
    if (!a) return title + '需要选择首选模型';
    if (a === b) return title + '的备选与首选重复';
    const missing = [a, b].find((k) => k && !options.some((o) => sourceKey(o) === k));
    return missing ? title + '的 ' + savedLabel(missing) + ' 暂不可用' : null;
  }
  const problem =
    issue('主规划', lead, leaders) ??
    issue('开发', execute) ??
    issue('方案与诊断', design) ??
    issue('独立复核', review) ??
    issue('测试', test);
  const differs = (a: Chain, b: Chain) => a.some((k, i) => k !== b[i]);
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
    !!group?.classifierConfig.sources &&
    !differs(lead, savedLead) &&
    !differs(execute, savedExecution) &&
    !differs(design, saved(rule('team_design'), savedLead[0])) &&
    !differs(review, saved(rule('team_review'), savedLead[0])) &&
    !differs(test, saved(rule('team_test'), savedExecution[0]));
  const valid = !problem && !refreshing && !unchanged;
  const row = (id: Duty, title: string, pair: Chain, options = choices) => (
    <div className="routing-planner-row" key={id}>
      <strong className="routing-meta-label">{title}</strong>
      {pair.map((value, i) => (
        <select
          key={i}
          aria-label={title + (i ? '备选' : '首选')}
          className="filter-select"
          style={{ flex: '1 1 180px', minWidth: 0 }}
          value={value}
          title={sources.has(value) ? label(sources.get(value)!) : undefined}
          disabled={busy}
          onChange={(e) => {
            const selection = e.currentTarget.value;
            setDraft((prev) => {
              const copy = { ...prev };

              const next: Chain = [...pair];
              next[i] = selection;
              if (!i && next[1] === next[0]) next[1] = '';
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
                disabled={i === 1 && pair[0] === sourceKey(o)}
                value={sourceKey(o)}
              >
                {i ? '备选' : '首选'} · {denied.has(sourceKey(o)) ? '上次无权调用 · ' : ''}
                {label(o)}
              </option>
            ))}
        </select>
      ))}
    </div>
  );
  async function save() {
    if (busy || !valid) return;
    setBusy(true);
    setError('');
    try {
      const roles = new Map<string, RosterAgent>();
      async function bind(keys: Chain, kind: Duty) {
        const ids: string[] = [];
        for (const key of keys.filter(Boolean)) {
          const option = sources.get(key)!;
          const readOnly = kind === 'review' || kind === 'design';
          const tag = (readOnly ? 'review' : kind === 'test' ? 'execute' : kind) + key;
          const name =
            {
              lead: '主规划',
              execute: '执行',
              review: design.includes(key) ? '设计与复核' : '独立复核',
              design: '方案设计',
              test: '测试',
            }[kind] +
            ' · ' +
            label(option);
          const existing = rosterAgents.find(
            (a) =>
              a.enabled &&
              a.displayName === name &&
              a.model === option.model &&
              a.adapterId === option.adapterId &&
              a.canDelegate === (kind === 'lead') &&
              a.permissionMode === (readOnly ? 'readonly_review' : 'workspace_write'),
          );
          const agent =
            roles.get(tag) ??
            existing ??
            (await createRosterAgent({
              displayName: name,
              adapterId: option.adapterId,
              model: option.model,
              canDelegate: kind === 'lead',
              permissionMode: readOnly ? 'readonly_review' : 'workspace_write',
              defaultTrustMode: readOnly ? 'strict' : 'sandbox_smart',
            }));
          roles.set(tag, agent);
          ids.push(agent.id);
        }
        return ids;
      }
      const planners = await bind(lead, 'lead'),
        workers = await bind(execute, 'execute'),
        reviewers = await bind(review, 'review'),
        designers = await bind(design, 'design'),
        testers = await bind(test, 'test');
      const rules: TaskRoutingRule[] = [];
      function addRule(
        id: string,
        name: string,
        conditions: TaskRoutingRule['conditions'],
        targetRoleIds: string[],
        mode: TaskRoutingRule['executionMode'],
        verify = false,
      ) {
        rules.push({
          id: 'team_' + id,
          name,
          enabled: true,
          priority: 10 + rules.length * 10,
          conditions,
          targetRoleIds,
          executionMode: mode,
          effortOverride: null,
          verifyReviewerRoleId: verify ? reviewers[0]! : null,
        });
      }
      addRule(
        'plan',
        '跨模块规划',
        [{ kind: 'cross_domain', value: true }],
        planners,
        'planner_dag',
        true,
      );
      addRule(
        'review',
        '独立复核',
        [{ kind: 'category', values: ['code_review', 'plan_review'] }],
        reviewers,
        'direct_specialist',
      );
      addRule(
        'design',
        '方案设计与疑难定位',
        [{ kind: 'category', values: ['solution_design'] }],
        designers,
        'direct_specialist',
      );
      addRule(
        'test',
        '测试与验证',
        [{ kind: 'category', values: ['test_debug'] }],
        testers,
        'direct_specialist',
        true,
      );
      addRule(
        'execute',
        '开发与快修',
        [{ kind: 'category', values: ['frontend', 'backend', 'quick_edit', 'docs_ops'] }],
        workers,
        'direct_specialist',
        true,
      );
      const magpieDetected = Boolean(
        driversModels?.magpieCatalog?.detected &&
        driversModels.magpieCatalog.endpointUrl &&
        driversModels.magpieCatalog.models.some((m) => !m.isRoutingGroup),
      );
      await saveActiveRoutingGroup({
        workspaceId,
        name: '两组模型分工',
        note: '设计、诊断与复核 / 开发、测试与快修',
        mainPlannerRoleId: planners[0]!,
        fallbackPlannerRoleIds: planners.slice(1),
        candidateRolePoolIds: workers,
        rules,
        classifierConfig: {
          mode: magpieDetected ? 'auto_fast' : 'cli_rpc',
          model: null,
          confidenceThreshold: 0.45,
          sources: [...roles.values()].map((a) => ({
            roleId: a.id,
            adapterId: a.adapterId,
            model: a.model ?? null,
          })),
        },
        summary: '确认两组模型与职责备选',
      });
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
      </details>
      <div className="routing-planner-row">
        <Button
          size="sm"
          variant="primary"
          disabled={!valid || busy}
          loading={busy}
          onClick={() => void save()}
        >
          {unchanged && !problem ? '分工已生效' : '确认分工'}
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
