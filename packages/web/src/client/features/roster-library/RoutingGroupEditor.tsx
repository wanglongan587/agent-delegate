import { ModelTeamSetup } from './ModelTeamSetup.js';
import {
  type RosterAgent,
  type RoutingCompilationPreview,
  supportsPlannerMcp,
  type TaskRoutingGroup,
  type TaskRoutingGroupRevision,
  type TaskRoutingReceipt,
  type TaskRoutingRule,
} from '@agent-delegate/contracts';
import { History, Info, Play, Save, Sparkles, Wand2 } from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppStore } from '../../shared/state/app-store.js';
import { Badge, Button } from '../../shared/ui/index.js';
import { DelegationFlowModal, DelegationFlowPanel } from '../delegation-flow/index.js';
import { QuickRoleDrawer } from './QuickRoleDrawer.js';
import {
  buildDryRunDraftGroupPayload,
  cloneRoutingRule,
  reconcileDryRunReceiptWithDraftGroup,
  type RoutingGroupDraftBaseline,
  sameRoutingRuleList,
  sameStringList,
  synthesizeFallbackGroup,
} from './routing-group-helpers.js';
import { RoutingMetaAndPoolCards } from './RoutingMetaAndPoolCards.js';
import { RoutingModals } from './RoutingModals.js';
import { RoutingRuleListCard } from './RoutingRuleListCard.js';
import { TaskRoutingReceiptBar } from './TaskRoutingReceipt.js';

interface RoutingGroupEditorProps {
  readonly workspaceId: string | null;
  readonly onDirtyChange?: (dirty: boolean) => void;
}

export function RoutingGroupEditor({
  workspaceId,
  onDirtyChange,
}: RoutingGroupEditorProps): ReactElement {
  const doctorReport = useAppStore((s) => s.doctorReport);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const driversModels = useAppStore((s) => s.driversModels);
  const activeRoutingGroupByScope = useAppStore((s) => s.activeRoutingGroupByScope);
  const loadActiveRoutingGroup = useAppStore((s) => s.loadActiveRoutingGroup);
  const saveActiveRoutingGroup = useAppStore((s) => s.saveActiveRoutingGroup);
  const compileNaturalLanguageRouting = useAppStore((s) => s.compileNaturalLanguageRouting);
  const applyCompiledRouting = useAppStore((s) => s.applyCompiledRouting);
  const dryRunRouting = useAppStore((s) => s.dryRunRouting);
  const listRoutingGroupRevisions = useAppStore((s) => s.listRoutingGroupRevisions);
  const rollbackRoutingGroup = useAppStore((s) => s.rollbackRoutingGroup);
  const applyRecommendedTeam = useAppStore((s) => s.applyRecommendedTeam);
  const updateRosterAgent = useAppStore((s) => s.updateRosterAgent);
  const unsavedDraftSource = useAppStore((s) => s.unsavedDraftSource);
  const setUnsavedDraftSource = useAppStore((s) => s.setUnsavedDraftSource);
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

  const [draftName, setDraftName] = useState('高低搭配智能路由组');
  const [draftNote, setDraftNote] = useState('');
  const [draftMainPlannerId, setDraftMainPlannerId] = useState('');
  const [draftFallbackPlanners, setDraftFallbackPlanners] = useState<readonly string[]>([]);
  const [draftPoolIds, setDraftPoolIds] = useState<readonly string[]>([]);
  const [draftRules, setDraftRules] = useState<readonly TaskRoutingRule[]>([]);
  const [baseline, setBaseline] = useState<RoutingGroupDraftBaseline | null>(null);
  const [saving, setSaving] = useState(false);
  const [applyingRecommended, setApplyingRecommended] = useState(false);
  const [highlightedRuleId, setHighlightedRuleId] = useState<string | null>(null);

  const [roleDrawerOpen, setRoleDrawerOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<RosterAgent | null>(null);
  const [nlModalOpen, setNlModalOpen] = useState(false);
  const [nlInstruction, setNlInstruction] = useState('');
  const [nlCompiling, setNlCompiling] = useState(false);
  const [nlApplying, setNlApplying] = useState(false);
  const [nlPreview, setNlPreview] = useState<RoutingCompilationPreview | null>(null);
  const [nlError, setNlError] = useState<string | null>(null);

  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [revisions, setRevisions] = useState<readonly TaskRoutingGroupRevision[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [rollingBackRev, setRollingBackRev] = useState<number | null>(null);

  const [showTeams, setShowTeams] = useState(false);
  const [dryRunModalOpen, setDryRunModalOpen] = useState(false);
  const [theaterModalOpen, setTheaterModalOpen] = useState(false);
  const [studioPreviewSource, setStudioPreviewSource] = useState<'dryrun' | 'rule'>('dryrun');
  const [theaterFocusRule, setTheaterFocusRule] = useState(false);
  const [dryRunPrompt, setDryRunPrompt] = useState('');
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunReceipt, setDryRunReceipt] = useState<TaskRoutingReceipt | null>(null);
  const [dryRunSeq, setDryRunSeq] = useState(0);
  const [previewRuleSeq, setPreviewRuleSeq] = useState(0);

  const dirty = useMemo(() => {
    if (baseline === null) return false;
    return (
      draftName !== baseline.name ||
      draftNote !== baseline.note ||
      draftMainPlannerId !== baseline.mainPlannerRoleId ||
      !sameStringList(draftFallbackPlanners, baseline.fallbackPlannerRoleIds) ||
      !sameStringList(draftPoolIds, baseline.candidateRolePoolIds) ||
      !sameRoutingRuleList(draftRules, baseline.rules)
    );
  }, [
    baseline,
    draftName,
    draftNote,
    draftMainPlannerId,
    draftFallbackPlanners,
    draftPoolIds,
    draftRules,
  ]);

  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    if (onDirtyChange !== undefined) {
      onDirtyChange(dirty);
      return;
    }
    if (dirty) {
      if (unsavedDraftSource === null) setUnsavedDraftSource('assets');
    } else if (unsavedDraftSource === 'assets') {
      setUnsavedDraftSource(null);
    }
  }, [dirty, onDirtyChange, unsavedDraftSource, setUnsavedDraftSource]);

  useEffect(() => {
    return () => {
      if (onDirtyChangeRef.current !== undefined) {
        onDirtyChangeRef.current(false);
      } else if (useAppStore.getState().unsavedDraftSource === 'assets') {
        setUnsavedDraftSource(null);
      }
    };
  }, [setUnsavedDraftSource]);

  useEffect(() => {
    setBaseline(null);
    setHighlightedRuleId(null);
    setDryRunReceipt(null);
    void loadActiveRoutingGroup(workspaceId);
  }, [workspaceId, loadActiveRoutingGroup]);

  const effectiveGroup: TaskRoutingGroup = useMemo(
    () =>
      activeEntry !== null ? activeEntry.group : synthesizeFallbackGroup(rosterAgents, workspaceId),
    [activeEntry, rosterAgents, workspaceId],
  );

  const liveDraftGroup: TaskRoutingGroup = useMemo(
    () => ({
      ...effectiveGroup,
      name: draftName,
      note: draftNote,
      mainPlannerRoleId: draftMainPlannerId || effectiveGroup.mainPlannerRoleId,
      fallbackPlannerRoleIds: [...draftFallbackPlanners],
      candidateRolePoolIds: [...draftPoolIds],
      rules: [...draftRules],
    }),
    [
      effectiveGroup,
      draftName,
      draftNote,
      draftMainPlannerId,
      draftFallbackPlanners,
      draftPoolIds,
      draftRules,
    ],
  );

  const previewVersion = useRef(0);
  // Reviewer-only edits can be projected locally. A changed match or candidate set needs a new decision.
  const previewKey = JSON.stringify([
    liveDraftGroup.classifierConfig,
    liveDraftGroup.mainPlannerRoleId,
    liveDraftGroup.fallbackPlannerRoleIds,
    liveDraftGroup.candidateRolePoolIds,
    liveDraftGroup.rules.map((r) => [r.id, r.enabled, r.priority, r.conditions, r.targetRoleIds]),
  ]);
  useEffect(() => {
    previewVersion.current++;
    setDryRunReceipt(null);
    setDryRunning(false);
  }, [previewKey]);
  const effectiveDryRunReceipt = useMemo(
    () =>
      reconcileDryRunReceiptWithDraftGroup(
        dryRunReceipt,
        liveDraftGroup,
        rosterAgents,
        doctorReport,
        driversModels,
      ),
    [dryRunReceipt, liveDraftGroup, rosterAgents, doctorReport, driversModels],
  );

  const hydrateFromGroup = useCallback((group: TaskRoutingGroup): void => {
    const fallbackCopy = [...group.fallbackPlannerRoleIds];
    const poolCopy = [...group.candidateRolePoolIds];
    const rulesCopy = group.rules.map(cloneRoutingRule);
    setDraftName(group.name);
    setDraftNote(group.note);
    setDraftMainPlannerId(group.mainPlannerRoleId);
    setDraftFallbackPlanners(fallbackCopy);
    setDraftPoolIds(poolCopy);
    setDraftRules(rulesCopy);
    setBaseline({
      name: group.name,
      note: group.note,
      mainPlannerRoleId: group.mainPlannerRoleId,
      fallbackPlannerRoleIds: fallbackCopy,
      candidateRolePoolIds: poolCopy,
      rules: rulesCopy.map(cloneRoutingRule),
    });
  }, []);

  useEffect(() => {
    if (!dirty) hydrateFromGroup(effectiveGroup);
  }, [effectiveGroup, dirty, hydrateFromGroup]);

  const agentById = useMemo(() => new Map(rosterAgents.map((a) => [a.id, a])), [rosterAgents]);
  const plannerEligibleAgents = useMemo(
    () => rosterAgents.filter((a) => supportsPlannerMcp(a.adapterId, doctorReport)),
    [rosterAgents, doctorReport],
  );

  const orderedPoolAgents = useMemo(() => {
    const seen = new Set<string>();
    const list: RosterAgent[] = [];
    for (const id of draftPoolIds) {
      const a = agentById.get(id);
      if (a !== undefined && !seen.has(a.id)) {
        seen.add(a.id);
        list.push(a);
      }
    }
    for (const a of rosterAgents) {
      if (a.id !== draftMainPlannerId && !seen.has(a.id)) {
        seen.add(a.id);
        list.push(a);
      }
    }
    return list;
  }, [draftPoolIds, agentById, rosterAgents, draftMainPlannerId]);

  const readOnlyReviewers = useMemo(
    () =>
      rosterAgents.filter(
        (a) =>
          a.enabled &&
          ((a.permissionMode ?? 'workspace_write') === 'readonly_review' ||
            a.monogram === 'CR' ||
            a.monogram === 'SR' ||
            a.monogram === 'AR'),
      ),
    [rosterAgents],
  );

  const handleMovePool = (index: number, delta: -1 | 1): void => {
    const ids = orderedPoolAgents.map((a) => a.id);
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= ids.length) return;
    const copy = [...ids];
    const tmp = copy[index]!;
    copy[index] = copy[nextIdx]!;
    copy[nextIdx] = tmp;
    setDraftPoolIds(copy);
  };

  const handleToggleAgentEnabled = async (agent: RosterAgent): Promise<void> => {
    try {
      await updateRosterAgent(agent.id, { enabled: !agent.enabled });
    } catch (err) {
      pushNotification(
        'error',
        '切换角色状态失败',
        err instanceof Error ? err.message : '无法更新角色启用状态。',
      );
    }
  };

  const updateRule = (ruleId: string, updater: (r: TaskRoutingRule) => TaskRoutingRule): void => {
    setDraftRules((prev) => prev.map((r) => (r.id === ruleId ? updater(r) : r)));
  };

  const handleMoveRule = (index: number, delta: -1 | 1): void => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= draftRules.length) return;
    const copy = [...draftRules];
    const tmp = copy[index]!;
    copy[index] = copy[nextIdx]!;
    copy[nextIdx] = tmp;
    setDraftRules(copy.map((r, i) => ({ ...r, priority: (i + 1) * 10 })));
  };

  const handleAddRule = (): void => {
    const defaultTarget =
      orderedPoolAgents.find((a) => a.enabled)?.id ?? draftMainPlannerId ?? rosterAgents[0]?.id;
    if (!defaultTarget) {
      setRoleDrawerOpen(true);
      return;
    }
    const nextIdx = draftRules.length + 1;
    const newRule: TaskRoutingRule = {
      id: `rule_custom_${Date.now()}_${nextIdx}`,
      enabled: true,
      priority: nextIdx * 10,
      name: `自定义规则 #${nextIdx}`,
      conditions: [{ kind: 'category', values: ['backend'] }],
      targetRoleIds: [defaultTarget],
      effortOverride: null,
      executionMode: 'auto_by_scope',
      verifyReviewerRoleId: null,
    };
    setDraftRules((prev) => [...prev, newRule]);
  };

  const handleRemoveRule = (ruleId: string): void => {
    setDraftRules((prev) =>
      prev.filter((r) => r.id !== ruleId).map((r, i) => ({ ...r, priority: (i + 1) * 10 })),
    );
  };

  const handleSaveGroup = async (): Promise<void> => {
    const trimmedName = draftName.trim();
    if (trimmedName.length === 0 || !draftMainPlannerId) {
      pushNotification('error', '无法保存路由组', '请先填写路由组名称并指定主规划器角色。');
      return;
    }
    setSaving(true);
    try {
      const res = await saveActiveRoutingGroup({
        workspaceId,
        classifierConfig: effectiveGroup.classifierConfig,
        name: trimmedName,
        note: draftNote.trim(),
        mainPlannerRoleId: draftMainPlannerId,
        fallbackPlannerRoleIds: [...draftFallbackPlanners],
        candidateRolePoolIds: orderedPoolAgents.map((a) => a.id),
        rules: draftRules.map((r, i) => ({ ...r, priority: (i + 1) * 10 })),
        summary: '手动保存任务委派路由组配置',
      });
      hydrateFromGroup(res.group);
      pushNotification(
        'success',
        '路由组已保存并启用',
        `当前版本 #${res.group.revision} 已立即生效。`,
      );
    } catch (err) {
      pushNotification(
        'error',
        '保存路由组失败',
        err instanceof Error ? err.message : '保存任务委派路由组失败。',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleApplyRecommended = async (): Promise<void> => {
    setApplyingRecommended(true);
    try {
      const res = await applyRecommendedTeam(workspaceId);
      hydrateFromGroup(res.group);
      setDryRunReceipt(null);
      setHighlightedRuleId(null);
      pushNotification(
        'success',
        '已启用推荐团队与路由组',
        `已就绪 ${res.roles.length} 个中文角色与 ${res.group.rules.length} 条高低搭配派工规则。`,
      );
    } catch (err) {
      pushNotification(
        'error',
        '应用推荐团队失败',
        err instanceof Error ? err.message : '无法应用推荐团队。',
      );
    } finally {
      setApplyingRecommended(false);
    }
  };

  const handleCompileNl = async (importMagpieGroupId?: string): Promise<void> => {
    const instr =
      nlInstruction.trim() ||
      (importMagpieGroupId ? `导入 Magpie 路由组 ${importMagpieGroupId}` : '');
    if (instr.length === 0) {
      setNlError('请用自然语言描述你的派工偏好。');
      return;
    }
    setNlCompiling(true);
    setNlError(null);
    try {
      const preview = await compileNaturalLanguageRouting({
        workspaceId,
        instruction: instr,
        ...(importMagpieGroupId ? { importMagpieGroupId } : {}),
      });
      setNlPreview(preview);
    } catch (err) {
      setNlError(err instanceof Error ? err.message : '解析自然语言规则失败。');
    } finally {
      setNlCompiling(false);
    }
  };

  const handleApplyNlPreview = async (): Promise<void> => {
    if (nlPreview === null) return;
    setNlApplying(true);
    try {
      const res = await applyCompiledRouting({
        workspaceId,
        summary: `自然语言智能修改：${nlPreview.instruction.slice(0, 60)}`,
        proposedName: nlPreview.proposedName,
        proposedNote: nlPreview.proposedNote,
        proposedMainPlannerRoleId: nlPreview.proposedMainPlannerRoleId,
        proposedCandidateRolePoolIds: nlPreview.proposedCandidateRolePoolIds,
        proposedRolesToCreate: nlPreview.proposedRolesToCreate,
        proposedRules: nlPreview.proposedRules,
      });
      hydrateFromGroup(res.group);
      setDryRunReceipt(null);
      setHighlightedRuleId(null);
      setNlModalOpen(false);
      setNlPreview(null);
      setNlInstruction('');
      pushNotification(
        'success',
        '智能修改已生效',
        `新建 ${res.createdRoles.length} 个专职角色，生成 ${res.group.rules.length} 条派工规则（版本 #${res.group.revision}）。`,
      );
    } catch (err) {
      setNlError(err instanceof Error ? err.message : '应用智能修改失败。');
    } finally {
      setNlApplying(false);
    }
  };

  const handleOpenHistory = async (): Promise<void> => {
    setHistoryModalOpen(true);
    if (!activeEntry?.persisted) {
      setRevisions([]);
      return;
    }
    setHistoryLoading(true);
    try {
      const res = await listRoutingGroupRevisions(effectiveGroup.id);
      setRevisions(res.revisions);
    } catch {
      setRevisions([]);
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleRollback = async (targetRevision: number): Promise<void> => {
    setRollingBackRev(targetRevision);
    try {
      const res = await rollbackRoutingGroup(effectiveGroup.id, targetRevision);
      hydrateFromGroup(res.group);
      setDryRunReceipt(null);
      setHighlightedRuleId(null);
      setHistoryModalOpen(false);
      pushNotification(
        'success',
        '已回滚路由组',
        `已恢复至历史版本 #${targetRevision} 的规则配置。`,
      );
    } catch (err) {
      pushNotification(
        'error',
        '回滚失败',
        err instanceof Error ? err.message : '无法回滚到该历史版本。',
      );
    } finally {
      setRollingBackRev(null);
    }
  };

  const handleDryRun = async (promptToTest?: string): Promise<void> => {
    const prompt = (promptToTest ?? dryRunPrompt).trim();
    if (prompt.length === 0) return;
    const version = ++previewVersion.current;
    setDryRunReceipt(null);
    setDryRunPrompt(prompt);
    setDryRunning(true);
    try {
      const res = await dryRunRouting({
        workspaceId,
        prompt,
        ...(dirty
          ? {
              draftGroup: buildDryRunDraftGroupPayload(
                liveDraftGroup,
                orderedPoolAgents.map((a) => a.id),
              ),
            }
          : {}),
      });
      if (previewVersion.current !== version) return;
      setDryRunReceipt(res.receipt);
      setDryRunSeq((n) => n + 1);
      setStudioPreviewSource('dryrun');
      setHighlightedRuleId(res.receipt.matchedRuleId);
    } catch (err) {
      pushNotification(
        'error',
        '试算派工失败',
        err instanceof Error ? err.message : '无法试算该任务的派工路径。',
      );
    } finally {
      if (previewVersion.current === version) setDryRunning(false);
    }
  };

  return (
    <section
      className="routing-editor"
      id="routing-group-editor"
      aria-label="动态派工路由组配置工作台"
    >
      {!dirty && (showTeams || effectiveGroup.classifierConfig.sources) && (
        <section aria-label="模型分工">
          <h2 className="routing-header__title">模型分工</h2>
          {activeEntry?.persisted && !effectiveGroup.classifierConfig.sources && (
            <p>确认后将启用两组分工，替换当前规则。历史版本会保留，恢复名单外的模型需重新授权。</p>
          )}
          <ModelTeamSetup
            key={effectiveGroup.id + effectiveGroup.revision}
            workspaceId={workspaceId}
            group={effectiveGroup.classifierConfig.sources ? effectiveGroup : null}
            onSaved={() => setShowTeams(false)}
          />
        </section>
      )}
      <div className="routing-header">
        <div className="routing-header__title-group">
          <h2 className="routing-header__title">
            {effectiveGroup.classifierConfig.sources ? '高级规则' : '动态派工路由组'}
          </h2>
          {!effectiveGroup.classifierConfig.sources && (
            <Button
              size="sm"
              variant="secondary"
              disabled={dirty}
              onClick={() => setShowTeams(!showTeams)}
            >
              {showTeams ? '取消' : '按两组模型配置'}
            </Button>
          )}
          <Badge variant={activeEntry?.persisted ? 'success' : 'default'}>
            {activeEntry?.persisted
              ? `已启用 · v${effectiveGroup.revision}`
              : '预览草稿 · 保存后启用自动派工'}
          </Badge>
          {dirty ? <Badge variant="default">有未保存改动</Badge> : null}
        </div>
        <div className="routing-header__actions">
          <Button
            size="sm"
            variant="ghost"
            data-act="routing-dry-run-open"
            onClick={() => setDryRunModalOpen(true)}
          >
            <Play size={14} strokeWidth={1.5} />
            <span>试算派工</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            data-act="routing-history-open"
            onClick={() => void handleOpenHistory()}
          >
            <History size={14} strokeWidth={1.5} />
            <span>历史{activeEntry?.persisted ? ` (${effectiveGroup.revision})` : ''}</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            data-act="routing-nl-open"
            onClick={() => {
              setNlError(null);
              setNlModalOpen(true);
            }}
          >
            <Sparkles size={14} strokeWidth={1.5} />
            <span>智能修改</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            loading={applyingRecommended}
            data-act="routing-recommended-team"
            onClick={() => void handleApplyRecommended()}
          >
            <Wand2 size={14} strokeWidth={1.5} />
            <span>一键推荐团队</span>
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={saving}
            disabled={saving || (!dirty && activeEntry?.persisted === true)}
            data-act="routing-save"
            onClick={() => void handleSaveGroup()}
          >
            <Save size={14} strokeWidth={1.5} />
            <span>{activeEntry?.persisted ? '保存修改' : '保存并启用'}</span>
          </Button>
        </div>
      </div>

      {driversModels?.magpieCatalog?.doubleRoutingHint ? (
        <div className="routing-hint-bar">
          <Info size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{driversModels.magpieCatalog.doubleRoutingHint}</span>
        </div>
      ) : null}

      <DelegationFlowPanel
        mode="studio"
        group={liveDraftGroup}
        rosterAgents={rosterAgents}
        doctorReport={doctorReport}
        driversModels={driversModels}
        dryRunPrompt={dryRunPrompt}
        onChangeDryRunPrompt={(p) => {
          previewVersion.current++;
          setDryRunning(false);
          setDryRunReceipt(null);
          setDryRunPrompt(p);
        }}
        dryRunning={dryRunning}
        dryRunReceipt={effectiveDryRunReceipt}
        dryRunSeq={dryRunSeq}
        onDryRun={(p) => handleDryRun(p)}
        previewRuleId={highlightedRuleId}
        previewRuleSeq={previewRuleSeq}
        onOpenTheater={() => {
          setTheaterFocusRule(studioPreviewSource === 'rule');
          setTheaterModalOpen(true);
        }}
      />
      {!dryRunModalOpen && effectiveDryRunReceipt !== null ? (
        <TaskRoutingReceiptBar
          receipt={effectiveDryRunReceipt}
          group={liveDraftGroup}
          turnStatus="dryrun"
          hidePinAction
          onOpenTopology={() => {
            setTheaterFocusRule(false);
            setTheaterModalOpen(true);
          }}
          onEditRules={() => {
            globalThis.document
              ?.querySelector('[aria-label="有序派工规则列表"]')
              ?.scrollIntoView({ behavior: 'auto', block: 'nearest' });
          }}
        />
      ) : null}

      <RoutingMetaAndPoolCards
        draftName={draftName}
        onChangeName={setDraftName}
        draftNote={draftNote}
        onChangeNote={setDraftNote}
        draftMainPlannerId={draftMainPlannerId}
        onChangeMainPlanner={(nextPlanner) => {
          setDraftMainPlannerId(nextPlanner);
          setDraftFallbackPlanners((prev) => prev.filter((id) => id !== nextPlanner));
        }}
        draftFallbackPlanners={draftFallbackPlanners}
        onAddFallbackPlanner={(nextId) => {
          if (!draftFallbackPlanners.includes(nextId)) {
            setDraftFallbackPlanners((prev) => [...prev, nextId]);
          }
        }}
        onRemoveFallbackPlanner={(fid) =>
          setDraftFallbackPlanners((prev) => prev.filter((id) => id !== fid))
        }
        plannerEligibleAgents={plannerEligibleAgents}
        agentById={agentById}
        orderedPoolAgents={orderedPoolAgents}
        onQuickAddRole={() => {
          setEditingRole(null);
          setRoleDrawerOpen(true);
        }}
        onEditRole={(agent) => {
          setEditingRole(agent);
          setRoleDrawerOpen(true);
        }}
        onToggleAgentEnabled={(agent) => void handleToggleAgentEnabled(agent)}
        onMovePool={handleMovePool}
      />

      <RoutingRuleListCard
        draftRules={draftRules}
        highlightedRuleId={highlightedRuleId}
        rosterAgents={rosterAgents}
        agentById={agentById}
        readOnlyReviewers={readOnlyReviewers}
        onAddRule={handleAddRule}
        onMoveRule={handleMoveRule}
        onRemoveRule={handleRemoveRule}
        onUpdateRule={updateRule}
        onSelectRule={(ruleId) => {
          setHighlightedRuleId(ruleId);
          setStudioPreviewSource('rule');
          setPreviewRuleSeq((n) => n + 1);
        }}
      />

      <DelegationFlowModal
        open={theaterModalOpen}
        onClose={() => setTheaterModalOpen(false)}
        mode="studio"
        workspaceId={workspaceId}
        group={liveDraftGroup}
        rosterAgents={rosterAgents}
        doctorReport={doctorReport}
        driversModels={driversModels}
        initialPrompt={dryRunPrompt}
        dryRunReceipt={effectiveDryRunReceipt}
        dryRunSeq={dryRunSeq}
        dryRunning={dryRunning}
        previewRuleId={theaterFocusRule ? highlightedRuleId : null}
        previewRuleSeq={theaterFocusRule ? previewRuleSeq : 0}
        onDryRun={(p) => handleDryRun(p)}
      />

      <QuickRoleDrawer
        open={roleDrawerOpen}
        editingAgent={editingRole}
        onClose={() => {
          setRoleDrawerOpen(false);
          setEditingRole(null);
        }}
        onSaved={(saved) => {
          if (!draftPoolIds.includes(saved.id) && saved.id !== draftMainPlannerId) {
            setDraftPoolIds((prev) => [...prev, saved.id]);
          }
        }}
      />

      <RoutingModals
        group={liveDraftGroup}
        nlModalOpen={nlModalOpen}
        onCloseNlModal={() => setNlModalOpen(false)}
        nlInstruction={nlInstruction}
        onChangeNlInstruction={(val) => {
          setNlInstruction(val);
          if (nlPreview !== null) setNlPreview(null);
        }}
        nlCompiling={nlCompiling}
        nlApplying={nlApplying}
        nlPreview={nlPreview}
        onClearNlPreview={() => setNlPreview(null)}
        nlError={nlError}
        magpieGroups={driversModels?.magpieCatalog?.routingGroups ?? []}
        onCompileNl={(gid) => void handleCompileNl(gid)}
        onApplyNlPreview={() => void handleApplyNlPreview()}
        historyModalOpen={historyModalOpen}
        onCloseHistoryModal={() => setHistoryModalOpen(false)}
        historyLoading={historyLoading}
        revisions={revisions}
        currentRevision={effectiveGroup.revision}
        rollingBackRev={rollingBackRev}
        onRollback={(rev) => void handleRollback(rev)}
        dryRunModalOpen={dryRunModalOpen}
        onCloseDryRunModal={() => setDryRunModalOpen(false)}
        dryRunPrompt={dryRunPrompt}
        onChangeDryRunPrompt={(p) => {
          previewVersion.current++;
          setDryRunning(false);
          setDryRunReceipt(null);
          setDryRunPrompt(p);
        }}
        dryRunning={dryRunning}
        dryRunReceipt={effectiveDryRunReceipt}
        onDryRun={(p) => void handleDryRun(p)}
      />
    </section>
  );
}
