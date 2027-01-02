import { supportsPlannerMcp } from '@agent-delegate/contracts';
import { Check, Plus, SlidersHorizontal, Sparkles, Wand2 } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Badge, Button } from '../../shared/ui/index.js';
import { ModelTeamSetup } from './ModelTeamSetup.js';
import { QuickRoleDrawer } from './QuickRoleDrawer.js';

interface TeamQuickSetupCardProps {
  readonly workspaceId: string | null;
  readonly compactOnly?: boolean;
}

export function TeamQuickSetupCard({
  workspaceId,
  compactOnly = false,
}: TeamQuickSetupCardProps): ReactElement {
  const doctorReport = useAppStore((s) => s.doctorReport);
  const driversModels = useAppStore((s) => s.driversModels);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const activeRoutingGroupByScope = useAppStore((s) => s.activeRoutingGroupByScope);
  const loadActiveRoutingGroup = useAppStore((s) => s.loadActiveRoutingGroup);
  const saveActiveRoutingGroup = useAppStore((s) => s.saveActiveRoutingGroup);
  const compileNaturalLanguageRouting = useAppStore((s) => s.compileNaturalLanguageRouting);
  const applyCompiledRouting = useAppStore((s) => s.applyCompiledRouting);
  const applyRecommendedTeam = useAppStore((s) => s.applyRecommendedTeam);
  const openRoutingStudio = useAppStore((s) => s.openRoutingStudio);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const scopeKey = workspaceId ?? '__global__';
  const rawActiveEntry =
    activeRoutingGroupByScope[scopeKey] ?? activeRoutingGroupByScope['__global__'] ?? null;
  const activeEntry =
    rawActiveEntry !== null &&
    rawActiveEntry.group !== undefined &&
    Array.isArray(rawActiveEntry.group.rules)
      ? rawActiveEntry
      : null;

  const [roleDrawerOpen, setRoleDrawerOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [nlDraft, setNlDraft] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!compactOnly && activeEntry === null) {
      void loadActiveRoutingGroup(workspaceId);
    }
  }, [compactOnly, activeEntry, workspaceId, loadActiveRoutingGroup]);

  const enabledAgents = useMemo(() => rosterAgents.filter((a) => a.enabled), [rosterAgents]);
  const plannerCandidates = useMemo(
    () => enabledAgents.filter((a) => supportsPlannerMcp(a.adapterId, doctorReport)),
    [enabledAgents, doctorReport],
  );

  const activeGroup = activeEntry?.group ?? null;
  const persisted = activeEntry?.persisted === true;
  const mainPlanner = useMemo(() => {
    const id = activeGroup?.mainPlannerRoleId;
    return (
      rosterAgents.find((a) => a.id === id) ??
      plannerCandidates.find((a) => a.canDelegate) ??
      plannerCandidates[0] ??
      null
    );
  }, [activeGroup, rosterAgents, plannerCandidates]);

  const enabledRuleCount = activeGroup?.rules.filter((r) => r.enabled).length ?? 0;
  const magpieModelCount =
    driversModels?.magpieCatalog?.detected === true ? driversModels.magpieCatalog.models.length : 0;
  const magpieReady = magpieModelCount > 0 && Boolean(driversModels?.magpieCatalog?.endpointUrl);

  const handleQuickApplyNl = async (): Promise<void> => {
    const instr = nlDraft.trim();
    if (instr.length === 0 || busy) {
      return;
    }
    setBusy(true);
    try {
      const preview = await compileNaturalLanguageRouting({
        workspaceId,
        instruction: instr,
      });
      const applied = await applyCompiledRouting({
        workspaceId,
        summary: `首屏快速配置：${instr.slice(0, 60)}`,
        proposedName: preview.proposedName,
        proposedNote: preview.proposedNote,
        proposedMainPlannerRoleId: preview.proposedMainPlannerRoleId,
        proposedCandidateRolePoolIds: preview.proposedCandidateRolePoolIds,
        proposedRolesToCreate: preview.proposedRolesToCreate,
        proposedRules: preview.proposedRules,
      });
      setNlDraft('');
      setExpanded(false);
      pushNotification(
        'success',
        '动态路由组已启用',
        `已创建 ${applied.createdRoles.length} 个角色并启用 ${applied.group.rules.length} 条派工规则。`,
      );
    } catch (err) {
      pushNotification(
        'error',
        '生成路由规则失败',
        err instanceof Error ? err.message : '无法解析自然语言规则。',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleApplyRecommended = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await applyRecommendedTeam(workspaceId);
      setExpanded(false);
      pushNotification(
        'success',
        '推荐团队与路由组已启用',
        `主规划器与 ${res.group.rules.length} 条派工规则已生效。`,
      );
    } catch (err) {
      pushNotification(
        'error',
        '启用推荐团队失败',
        err instanceof Error ? err.message : '无法应用推荐团队。',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleQuickChangePlanner = async (nextPlannerId: string): Promise<void> => {
    if (!nextPlannerId || busy) return;
    setBusy(true);
    try {
      await saveActiveRoutingGroup({
        workspaceId,
        name: activeGroup?.name ?? '高低搭配智能路由组',
        note: activeGroup?.note ?? '',
        mainPlannerRoleId: nextPlannerId,
        fallbackPlannerRoleIds: activeGroup?.fallbackPlannerRoleIds ?? [],
        candidateRolePoolIds:
          activeGroup?.candidateRolePoolIds ??
          enabledAgents.filter((a) => a.id !== nextPlannerId).map((a) => a.id),
        rules: activeGroup?.rules ?? [],
        summary: '快速切换主规划器角色',
      });
      pushNotification('success', '主规划器已更新', '后续复杂任务将由新的主规划器统筹拆解。');
    } catch (err) {
      pushNotification(
        'error',
        '切换主规划器失败',
        err instanceof Error ? err.message : '无法更新主规划器。',
      );
    } finally {
      setBusy(false);
    }
  };

  const showCompactStrip = (persisted || compactOnly) && !expanded;

  return (
    <>
      {showCompactStrip ? (
        <div className="team-quick-strip" data-testid="team-quick-strip">
          <div className="team-quick-strip__meta">
            <span>
              主规划器：
              <strong>
                {mainPlanner
                  ? `${mainPlanner.monogram ? `${mainPlanner.monogram} ` : ''}${mainPlanner.displayName}`
                  : '待指定'}
              </strong>
              {mainPlanner ? ` (${adapterDisplayName(mainPlanner.adapterId)})` : ''}
            </span>
            <span className="muted">·</span>
            <span>
              {persisted
                ? `已启用 ${enabledRuleCount} 条动态派工规则`
                : `${enabledAgents.length} 个角色待启用动态路由`}
            </span>
          </div>
          <div className="team-quick-strip__actions">
            <Button size="sm" variant="ghost" onClick={() => setRoleDrawerOpen(true)}>
              <Plus size={13} strokeWidth={1.6} />
              <span>新增角色</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                if (persisted && !activeGroup?.classifierConfig.sources) {
                  openRoutingStudio();
                } else {
                  setExpanded(true);
                  void loadActiveRoutingGroup(workspaceId);
                }
              }}
            >
              <SlidersHorizontal size={13} strokeWidth={1.5} />
              <span>{persisted ? '快速调整' : '配置路由'}</span>
            </Button>
          </div>
        </div>
      ) : (
        <section
          className="team-quick-card"
          data-testid="team-quick-setup-card"
          aria-label="团队与主规划器快速设定"
        >
          <div className="team-quick-card__head">
            <div>
              <h3 className="team-quick-card__title">确认两组模型</h3>
              <p className="team-quick-card__sub">
                日常任务自动分工。可单独调整设计、复核和测试模型。
              </p>
            </div>
            <Badge variant={persisted ? 'success' : magpieReady ? 'info' : 'default'}>
              {persisted
                ? `已启用 ${enabledRuleCount} 条规则${activeGroup?.classifierConfig.mode === 'auto_fast' ? ' · Magpie 快筛就绪' : ''}`
                : magpieReady
                  ? `已检出 Magpie（${magpieModelCount} 模型）· 待确认启用`
                  : '未启用自动路由'}
            </Badge>
          </div>

          <ModelTeamSetup
            workspaceId={workspaceId}
            group={persisted ? activeGroup : null}
            key={(activeGroup?.id ?? '') + activeGroup?.revision}
            onSaved={() => setExpanded(false)}
          />
          <details>
            <summary>高级设置 · 角色与路由规则</summary>
            <div className="routing-planner-row">
              <label className="routing-meta-label" htmlFor="quick-main-planner-select">
                主规划器
              </label>
              <select
                id="quick-main-planner-select"
                className="filter-select"
                style={{ flex: '1 1 220px' }}
                value={mainPlanner?.id ?? ''}
                disabled={busy || plannerCandidates.length === 0}
                onChange={(e) => void handleQuickChangePlanner(e.target.value)}
              >
                {plannerCandidates.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.monogram ? `${a.monogram} ` : ''}
                    {a.displayName} · {adapterDisplayName(a.adapterId)}
                    {a.model ? ` · ${a.model}` : ''}
                  </option>
                ))}
              </select>
              <Button size="sm" variant="secondary" onClick={() => setRoleDrawerOpen(true)}>
                <Plus size={13} strokeWidth={1.6} />
                <span>自定义角色</span>
              </Button>
            </div>

            {enabledAgents.length > 0 ? (
              <div className="team-quick-card__roles">
                {enabledAgents.slice(0, 6).map((agent) => (
                  <span key={agent.id} className="routing-chip">
                    <span className="mono">
                      {(agent.monogram ?? agent.displayName.slice(0, 2)).toUpperCase()}
                    </span>
                    <span>{agent.displayName}</span>
                    <span className="muted">· {adapterDisplayName(agent.adapterId)}</span>
                  </span>
                ))}
              </div>
            ) : null}

            <div className="team-quick-card__nl">
              <input
                className="input"
                aria-label="用自然语言配置派工路由规则"
                placeholder="一句话配置规则：如 方案设计审核用GPT，前端用Antigravity，简单任务用Pi"
                value={nlDraft}
                onChange={(e) => setNlDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleQuickApplyNl();
                  }
                }}
              />
              <Button
                size="sm"
                variant="primary"
                loading={busy}
                disabled={busy || nlDraft.trim().length === 0}
                onClick={() => void handleQuickApplyNl()}
              >
                <Sparkles size={13} strokeWidth={1.5} />
                <span>生成并启用</span>
              </Button>
            </div>

            <div className="routing-planner-row">
              <Button
                size="sm"
                variant="secondary"
                loading={busy}
                data-act="quick-apply-recommended"
                onClick={() => void handleApplyRecommended()}
              >
                <Wand2 size={13} strokeWidth={1.5} />
                <span>一键启用推荐中文团队与高低搭配路由组</span>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => openRoutingStudio()}>
                <SlidersHorizontal size={13} strokeWidth={1.5} />
                <span>打开完整路由组工作台</span>
              </Button>
              {expanded ? (
                <Button size="sm" variant="ghost" onClick={() => setExpanded(false)}>
                  <Check size={13} strokeWidth={1.5} />
                  <span>收起</span>
                </Button>
              ) : null}
            </div>
          </details>
          {expanded && (
            <Button size="sm" variant="ghost" onClick={() => setExpanded(false)}>
              取消
            </Button>
          )}
        </section>
      )}

      <QuickRoleDrawer open={roleDrawerOpen} onClose={() => setRoleDrawerOpen(false)} />
    </>
  );
}
