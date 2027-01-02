import { useCallback, useEffect, useState } from 'react';
import type { ActiveRoutingGroupResponse, TaskRoutingGroup } from '@agent-delegate/contracts';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button } from '../../shared/ui/index.js';
import { ModelTeamSetup } from './ModelTeamSetup.js';
import { RoutingGroupEditor } from './RoutingGroupEditor.js';

export function SchemePicker({
  workspaceId,
  compact = false,
  disabled = false,
}: {
  workspaceId: string;
  compact?: boolean;
  disabled?: boolean;
}) {
  const entry = useAppStore((s) => s.activeRoutingGroupByScope[workspaceId]);
  const [saving, setSaving] = useState(false);
  const library = entry?.library;
  if (!entry?.persisted || !library?.groups.length) return null;
  const current = entry.group;
  const choose = async (groupId: string | null, global = false) => {
    if (saving) return;
    const app = useAppStore.getState();
    setSaving(true);
    try {
      const snapshot = global ? await app.loadActiveRoutingGroup(null) : entry;
      if (!snapshot) throw new Error('无法读取默认方案，请刷新重试。');
      await app.changeRoutingSelection({
        action: 'select',
        workspaceId: global ? null : workspaceId,
        groupId,
        expectedVersion: snapshot.library?.version ?? 0,
        expectedRevision: snapshot.persisted ? snapshot.group.revision : 0,
      });
      if (global) await app.loadActiveRoutingGroup(workspaceId);
      app.pushNotification(
        'success',
        '已切换新任务的分工',
        '已排队、执行中的任务和追问继续使用原方案。',
      );
    } catch (err) {
      app.pushNotification(
        'error',
        '未能切换方案',
        err instanceof Error ? err.message : '请刷新后重试。',
      );
    } finally {
      setSaving(false);
    }
  };
  const defaultGroup = library.groups.find((g) => g.id === library.defaultId);
  return (
    <>
      <select
        className="filter-select scheme-picker"
        aria-label="新任务方案"
        title={'新任务 · ' + current.name + '，在办与排队任务沿用原方案'}
        disabled={saving || disabled}
        value={library.selectedId ?? ''}
        onChange={(e) => void choose(e.currentTarget.value || null)}
      >
        {defaultGroup && (
          <option value="">
            {compact ? '新任务 · ' : '跟随默认 · '}
            {defaultGroup.name}
          </option>
        )}
        {library.groups.map((group) => (
          <option key={group.id} value={group.id}>
            {compact ? '新任务 · ' : ''}
            {group.name}
          </option>
        ))}
      </select>
      {!compact &&
        library.defaultId !== current.id &&
        library.groups.some((g) => g.id === current.id && g.workspaceId === null) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={saving || disabled}
            onClick={() => void choose(current.id, true)}
          >
            设为默认
          </Button>
        )}
    </>
  );
}

function choices(
  group: TaskRoutingGroup,
  ids: string[],
  roster: ReturnType<typeof useAppStore.getState>['rosterAgents'],
) {
  return (
    ids
      .map((id) => {
        const source =
          group.classifierConfig.sources?.find((s) => s.roleId === id) ??
          roster.find((r) => r.id === id);
        if (!source) return '来源待核实';
        const status = roster.find((r) => r.id === id)?.enabled === false ? ' · 已停用' : '';
        return (
          adapterDisplayName(source.adapterId) +
          ' · ' +
          (source.model ?? '引擎默认') +
          (source.model?.includes('group/') ? ' · 上游选择' : '') +
          status
        );
      })
      .join(' → ') || '尚未指定'
  );
}

type Editor = { type: 'advanced' | 'create' | 'team' } | { type: 'override'; ruleId: string };
type Draft = { editor: Editor; entry: ActiveRoutingGroupResponse | undefined };

export function DelegationSettings({ workspaceId }: { workspaceId: string }) {
  const entry = useAppStore((s) => s.activeRoutingGroupByScope[workspaceId]);
  const workspaces = useAppStore((s) => s.workspaces);
  const roster = useAppStore((s) => s.rosterAgents);
  const load = useAppStore((s) => s.loadActiveRoutingGroup);
  const restore = useAppStore((s) => s.changeRoutingSelection);
  const guard = useAppStore((s) => s.requestGuardedAction);
  const source = useAppStore((s) => s.unsavedDraftSource);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState('');
  const selected = draft ? draft.entry : entry;
  const library = selected?.library;
  const group = selected?.persisted ? selected.group : null;
  const scenarios = group?.classifierConfig.sources
    ? group.rules.filter(
        (rule) =>
          rule.enabled &&
          ['team_plan', 'team_review', 'team_design', 'team_test', 'team_execute'].includes(
            rule.id,
          ),
      )
    : [];
  const base = library?.groups.find((g) => g.id === group?.id) ?? group;
  const editor = draft?.editor;
  const affected = workspaces.filter((w) => library?.affectedWorkspaceIds.includes(w.id));
  useEffect(() => {
    void load(workspaceId);
  }, [workspaceId, load]);
  useEffect(() => {
    if (dirty && source === null) useAppStore.getState().setUnsavedDraftSource('assets');
    if (!dirty && source === 'assets') useAppStore.getState().setUnsavedDraftSource(null);
  }, [dirty, source]);
  useEffect(
    () => () => {
      const app = useAppStore.getState();
      if (app.unsavedDraftSource === 'assets') app.setUnsavedDraftSource(null);
    },
    [],
  );
  const clear = useCallback(() => {
    setDraft(null);
    setDirty(false);
    setError('');
  }, []);
  const open = (next: Editor) =>
    guard(() => {
      clear();
      setDraft({ editor: next, entry });
    });
  const inherit = async (ruleId: string) => {
    if (!group || !library) return;
    setRestoring(true);
    setError('');
    try {
      await restore({
        action: 'override',
        workspaceId,
        ruleId,
        targetRoleIds: null,
        expectedRevision: group.revision,
        expectedVersion: library.version,
      });
      clear();
    } catch (err) {
      setError(err instanceof Error ? err.message : '未能恢复跟随。');
    } finally {
      setRestoring(false);
    }
  };
  return (
    <>
      <div className="assets-list">
        <div className="routing-header">
          <div className="routing-planner-row">
            <h1 className="routing-header__title">{group ? '新任务方案' : '确认两组模型'}</h1>
            {group && !library && <strong>{group.name}</strong>}
            <SchemePicker workspaceId={workspaceId} disabled={!!draft || restoring} />
          </div>
          {group && !draft && (
            <div className="routing-planner-row">
              <Button size="sm" variant="ghost" onClick={() => open({ type: 'create' })}>
                另存为新方案
              </Button>
              <Button size="sm" onClick={() => open({ type: 'team' })}>
                编辑方案
              </Button>
            </div>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        {group && !draft && (
          <>
            <p className="assets-sub">
              已排队和在办任务沿用原方案。要改变当前任务，请在对话里选择「本任务也切换」。
            </p>
            {base?.workspaceId && (
              <p className="assets-sub">
                这是项目独立方案。另存为新方案后，可以跨项目共享并设为默认。
              </p>
            )}
            <div className="scheme-groups">
              <article className="assets-doc">
                <strong>设计、诊断与独立复核</strong>
                <span>
                  {choices(
                    group,
                    [group.mainPlannerRoleId, ...group.fallbackPlannerRoleIds],
                    roster,
                  )}
                </span>
              </article>
              <article className="assets-doc">
                <strong>开发、测试与快修</strong>
                <span>
                  {choices(
                    group,
                    group.rules.find((r) => r.id === 'team_execute')?.targetRoleIds ??
                      group.candidateRolePoolIds,
                    roster,
                  )}
                </span>
              </article>
            </div>
            {library && scenarios.length > 0 && (
              <section className="assets-doc">
                <h2 className="routing-card__title">本项目的分工</h2>
                {scenarios.map((rule) => (
                  <button
                    className="scheme-rule"
                    type="button"
                    key={rule.id}
                    disabled={restoring}
                    onClick={() => open({ type: 'override', ruleId: rule.id })}
                  >
                    <strong>{rule.name}</strong>
                    <span>{choices(group, rule.targetRoleIds, roster)}</span>
                    <span>{library.overrides.includes(rule.id) ? '仅此项目' : '跟随方案'} ›</span>
                  </button>
                ))}
              </section>
            )}
          </>
        )}
        {draft && (
          <div className="routing-planner-row">
            <strong>
              {editor?.type === 'create'
                ? '保存并切换新方案'
                : editor?.type === 'override'
                  ? '仅此项目'
                  : '编辑方案'}
            </strong>
            {editor?.type !== 'override' && editor?.type !== 'create' && affected.length > 0 && (
              <span className="muted">影响项目 · {affected.map((w) => w.name).join('、')}</span>
            )}
            <Button variant="ghost" size="sm" onClick={() => guard(clear)}>
              返回
            </Button>
          </div>
        )}
        {editor?.type !== 'advanced' && (!group || !!draft) && (
          <ModelTeamSetup
            key={editor?.type ?? 'initial'}
            workspaceId={workspaceId}
            group={editor?.type === 'override' ? group : base}
            snapshot={selected ?? null}
            create={editor?.type === 'create'}
            {...(editor?.type === 'override' ? { scenario: editor.ruleId } : {})}
            onDirtyChange={setDirty}
            onSaved={clear}
          />
        )}
        {editor?.type === 'override' && library?.overrides.includes(editor.ruleId) && (
          <Button
            size="sm"
            disabled={restoring}
            onClick={() => guard(() => void inherit(editor.ruleId))}
          >
            恢复跟随方案
          </Button>
        )}
        {!draft && (
          <Button
            variant="ghost"
            size="sm"
            data-act="advanced-routing"
            onClick={() => open({ type: 'advanced' })}
          >
            高级设置 · 规则、试算与历史
          </Button>
        )}
      </div>
      {editor?.type === 'advanced' && (
        <RoutingGroupEditor workspaceId={workspaceId} onDirtyChange={setDirty} />
      )}
    </>
  );
}
