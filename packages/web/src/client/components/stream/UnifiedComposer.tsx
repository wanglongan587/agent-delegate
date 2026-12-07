import {
  supportsPlannerMcp,
  type AdapterId,
  type Channel,
  type ChannelMember,
  type DriversModelsResponse,
  type ReasoningEffort,
  type RosterAgent,
  type ScenarioProfile,
  type SilentGitInitRequestInput,
  type Skill,
  type UpdateChannelRequest,
  type Workspace,
} from '@agent-delegate/shared';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Clapperboard,
  CornerDownLeft,
  Folder,
  GitBranch,
  Layers,
  ListPlus,
  Send,
  Square,
  X,
} from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { getVocab } from '../../lib/vocab.js';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import type { ComposerAnchor, SettingsSection } from '../../stores/types.js';
import { Badge, Button, Modal } from '../ui/index.js';
import { ScenarioReceiptRail } from './ScenarioReceiptRail.js';

export interface UnifiedComposerProps {
  readonly channel: Channel;
  readonly workspace: Workspace | null;
  readonly activeRole: RosterAgent | undefined;
  readonly activeScenario: ScenarioProfile | null;
  readonly rosterAgents: readonly RosterAgent[];
  readonly members: readonly ChannelMember[];
  readonly skills: readonly Skill[];
  readonly scenarios: readonly ScenarioProfile[];
  readonly driversModels: DriversModelsResponse | null;
  readonly draft: string;
  readonly anchors: readonly ComposerAnchor[];
  readonly hasActiveRun: boolean;
  readonly submitting: boolean;
  readonly composerError: string | null;
  readonly directorMode: boolean;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly onChangeDraft: (draft: string) => void;
  readonly onRemoveAnchor: (anchorId: string) => void;
  readonly onSetDirectorMode: (enabled: boolean) => void;
  readonly onSelectScenario: (scenarioId: string | null) => void;
  readonly onUpdateChannel: (patch: UpdateChannelRequest) => Promise<void>;
  readonly onSilentGitInit?: (
    workspaceId: string,
    req?: SilentGitInitRequestInput,
  ) => Promise<void>;
  readonly onOpenSettings: (section: SettingsSection) => void;
  readonly onSendMessage: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
  ) => Promise<void>;
  readonly onSendDirector: (content: string, triggerTurnLoop: boolean) => Promise<void>;
  readonly onSteer: (prompt: string) => Promise<void>;
  readonly onQueue: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
  ) => Promise<void>;
  readonly onAbort: () => Promise<void>;
}

interface AutocompleteTrigger {
  readonly kind: 'mention' | 'skill';
  readonly query: string;
  readonly startIndex: number;
  readonly endIndex: number;
}

function detectAutocompleteTrigger(text: string, cursorPos: number): AutocompleteTrigger | null {
  const beforeCursor = text.slice(0, cursorPos);
  const match = /(?:^|\s)([@/])([^\s@/]*)$/.exec(beforeCursor);
  if (match === null) {
    return null;
  }
  const symbol = match[1];
  const query = match[2] ?? '';
  const tokenStart = beforeCursor.lastIndexOf(symbol);
  if (tokenStart < 0) {
    return null;
  }
  return {
    kind: symbol === '@' ? 'mention' : 'skill',
    query,
    startIndex: tokenStart,
    endIndex: cursorPos,
  };
}

function defaultEffortsForAdapter(adapterId: AdapterId): readonly ReasoningEffort[] {
  return adapterId === 'codex' || adapterId === 'pi'
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high'];
}

function splitPathBase(fullPath: string): string {
  const clean = fullPath.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx === -1 ? clean : clean.slice(idx + 1);
}

function shortModelLabel(rawModel: string | null | undefined): string | null {
  if (!rawModel) {
    return null;
  }
  return rawModel.replace(/^claude-/, '').replace(/^[^/]+\//, '');
}

export function UnifiedComposer({
  channel,
  workspace,
  activeRole,
  activeScenario,
  rosterAgents,
  members,
  skills,
  scenarios,
  driversModels,
  draft,
  anchors,
  hasActiveRun,
  submitting,
  composerError,
  directorMode,
  composerRef,
  onChangeDraft,
  onRemoveAnchor,
  onSetDirectorMode,
  onSelectScenario,
  onUpdateChannel,
  onSilentGitInit,
  onOpenSettings,
  onSendMessage,
  onSendDirector,
  onSteer,
  onQueue,
  onAbort,
}: UnifiedComposerProps): ReactElement {
  const vocab = getVocab(workspace);
  const channelReceipts = useAppStore((s) => s.channelReceipts);
  const latestReceiptByRunId = useAppStore((s) => s.latestReceiptByRunId);
  const hydrateRunReceipt = useAppStore((s) => s.hydrateRunReceipt);
  const activeRunIdsByChannel = useChatStore((s) => s.activeRunIdsByChannel);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);

  const [cursorPosition, setCursorPosition] = useState(0);
  const [mentionedIds, setMentionedIds] = useState<readonly string[]>([]);
  const [mentionedSkillIds, setMentionedSkillIds] = useState<readonly string[]>([]);
  const [activeAutocompleteIndex, setActiveAutocompleteIndex] = useState(0);
  const [openPop, setOpenPop] = useState<'isolation' | 'scenario' | 'role' | null>(null);
  const [directorTriggerTurnLoop, setDirectorTriggerTurnLoop] = useState(true);
  const [customModelDraft, setCustomModelDraft] = useState('');
  const [gitInitConfirmOpen, setGitInitConfirmOpen] = useState(false);
  const [gitInitBranch, setGitInitBranch] = useState('main');
  const [gitInitSubmitting, setGitInitSubmitting] = useState(false);
  const [gitInitError, setGitInitError] = useState<string | null>(null);
  const hydratedRunKeysRef = useRef<Set<string>>(new Set());

  const latestChannelRunId = useMemo(() => {
    const activeRuns = activeRunIdsByChannel[channel.id] ?? [];
    if (activeRuns.length > 0) {
      return activeRuns[activeRuns.length - 1] ?? null;
    }
    for (const stream of Object.values(liveStreamsByRunId)) {
      if (stream.channelId === channel.id) {
        return stream.runId;
      }
    }
    const msgs = messagesByChannel[channel.id] ?? [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const rid = msgs[i]?.metadata.runId;
      if (typeof rid === 'string' && rid.length > 0) {
        return rid;
      }
    }
    return null;
  }, [channel.id, activeRunIdsByChannel, liveStreamsByRunId, messagesByChannel]);

  const activeReceipt = useMemo(() => {
    if (latestChannelRunId !== null && latestReceiptByRunId[latestChannelRunId] !== undefined) {
      return latestReceiptByRunId[latestChannelRunId] ?? null;
    }
    return channelReceipts[channel.id] ?? null;
  }, [channel.id, channelReceipts, latestReceiptByRunId, latestChannelRunId]);

  useEffect(() => {
    if (latestChannelRunId === null) {
      return;
    }
    if (latestReceiptByRunId[latestChannelRunId] !== undefined) {
      return;
    }
    const attemptKey = `${channel.id}:${latestChannelRunId}`;
    if (hydratedRunKeysRef.current.has(attemptKey)) {
      return;
    }
    hydratedRunKeysRef.current.add(attemptKey);
    void hydrateRunReceipt(latestChannelRunId, { channelId: channel.id }).catch(() => undefined);
  }, [channel.id, latestChannelRunId, latestReceiptByRunId, hydrateRunReceipt]);

  useEffect(() => {
    setOpenPop(null);
    setMentionedIds([]);
    setMentionedSkillIds([]);
    setCursorPosition(0);
    setGitInitConfirmOpen(false);
    setGitInitError(null);
  }, [channel.id]);

  useEffect(() => {
    if (workspace?.kind !== 'folder') {
      setGitInitConfirmOpen(false);
    }
  }, [workspace?.kind]);

  useEffect(() => {
    setCustomModelDraft(channel.sessionModelOverride ?? '');
  }, [channel.id, channel.sessionModelOverride]);

  useEffect(() => {
    if (openPop === null || typeof globalThis.window === 'undefined') {
      return;
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpenPop(null);
      }
    };
    const onPointerDown = (event: globalThis.PointerEvent): void => {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest('.mention-popover, .studio-popover, .capsule-btn, .composer-capsules') ===
        null
      ) {
        setOpenPop(null);
      }
    };
    globalThis.window.addEventListener('keydown', onKeyDown, true);
    globalThis.window.addEventListener('pointerdown', onPointerDown);
    return () => {
      globalThis.window.removeEventListener('keydown', onKeyDown, true);
      globalThis.window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [openPop]);

  const rosterMap = useMemo(() => {
    const map = new Map<string, RosterAgent>();
    for (const agent of rosterAgents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [rosterAgents]);

  const enabledAgents = useMemo(() => rosterAgents.filter((a) => a.enabled), [rosterAgents]);
  const orchestrators = useMemo(
    () => enabledAgents.filter((a) => a.canDelegate),
    [enabledAgents],
  );
  const specialists = useMemo(
    () => enabledAgents.filter((a) => !a.canDelegate),
    [enabledAgents],
  );

  const mentionCandidates: readonly RosterAgent[] = useMemo(() => {
    if (members.length > 0) {
      const resolved = members
        .map((m) => rosterMap.get(m.rosterAgentId))
        .filter((a): a is RosterAgent => a !== undefined && a.enabled);
      if (resolved.length > 0) {
        return resolved;
      }
    }
    return enabledAgents;
  }, [members, rosterMap, enabledAgents]);

  const trigger = detectAutocompleteTrigger(draft, cursorPosition);

  const autocompleteItems: Array<
    | { readonly kind: 'mention'; readonly agent: RosterAgent }
    | { readonly kind: 'skill'; readonly skill: Skill }
  > = useMemo(() => {
    if (trigger === null) {
      return [];
    }
    const q = trigger.query.toLowerCase();
    if (trigger.kind === 'mention') {
      return mentionCandidates
        .filter(
          (a) =>
            a.displayName.toLowerCase().includes(q) || a.id.toLowerCase().includes(q),
        )
        .slice(0, 8)
        .map((agent) => ({ kind: 'mention' as const, agent }));
    }
    return skills
      .filter(
        (s) =>
          s.enabled !== false &&
          (s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)),
      )
      .slice(0, 8)
      .map((skill) => ({ kind: 'skill' as const, skill }));
  }, [trigger, mentionCandidates, skills]);

  useEffect(() => {
    setActiveAutocompleteIndex(0);
  }, [trigger?.kind, trigger?.query]);

  const activeEngineProbe = useMemo(() => {
    if (!activeRole || !driversModels) {
      return undefined;
    }
    return driversModels.engines.find((e) => e.adapterId === activeRole.adapterId);
  }, [activeRole, driversModels]);

  const availableModels: readonly string[] = useMemo(() => {
    const models = activeEngineProbe?.models ?? [];
    const current = channel.sessionModelOverride ?? activeRole?.model ?? null;
    if (current && !models.includes(current)) {
      return [current, ...models];
    }
    return models;
  }, [activeEngineProbe, channel.sessionModelOverride, activeRole?.model]);

  const supportedEfforts: readonly ReasoningEffort[] = useMemo(() => {
    if (activeEngineProbe !== undefined) {
      return activeEngineProbe.supportedEfforts;
    }
    if (activeRole !== undefined) {
      return defaultEffortsForAdapter(activeRole.adapterId);
    }
    return ['low', 'medium', 'high'];
  }, [activeEngineProbe, activeRole]);

  function applyAutocomplete(
    item:
      | { readonly kind: 'mention'; readonly agent: RosterAgent }
      | { readonly kind: 'skill'; readonly skill: Skill },
  ): void {
    if (trigger === null) {
      return;
    }
    const replacement =
      item.kind === 'mention' ? `@${item.agent.displayName} ` : `/${item.skill.name} `;
    const nextText =
      draft.slice(0, trigger.startIndex) + replacement + draft.slice(trigger.endIndex);
    const nextCursor = trigger.startIndex + replacement.length;
    onChangeDraft(nextText);
    setCursorPosition(nextCursor);
    if (item.kind === 'mention' && !mentionedIds.includes(item.agent.id)) {
      setMentionedIds((prev) => [...prev, item.agent.id]);
    }
    if (item.kind === 'skill' && !mentionedSkillIds.includes(item.skill.id)) {
      setMentionedSkillIds((prev) => [...prev, item.skill.id]);
    }
  }

  function buildFinalPayloadText(): {
    readonly content: string;
    readonly resolvedMentionIds: readonly string[];
    readonly resolvedSkillIds: readonly string[];
  } | null {
    const trimmed = draft.trim();
    if (trimmed.length === 0) {
      return null;
    }
    const anchorLines = anchors
      .filter(
        (a) =>
          !trimmed.includes(`[批注 ${a.filePath}:L${a.lineNo}] ${a.comment}`) &&
          !trimmed.includes(`[批注 ${splitPathBase(a.filePath)}:L${a.lineNo}] ${a.comment}`),
      )
      .map((a) => `[批注 ${splitPathBase(a.filePath)}:L${a.lineNo}] ${a.comment}`);
    const content = anchorLines.length > 0 ? `${anchorLines.join('\n')}\n\n${trimmed}` : trimmed;

    const matchedMentions = new Set(mentionedIds);
    for (const agent of mentionCandidates) {
      if (trimmed.includes(`@${agent.displayName}`) || trimmed.includes(`@${agent.id}`)) {
        matchedMentions.add(agent.id);
      }
    }

    const enabledSkills = skills.filter((sk) => sk.enabled !== false);
    const enabledSkillIds = new Set(enabledSkills.map((sk) => sk.id));
    const matchedSkills = new Set(mentionedSkillIds.filter((id) => enabledSkillIds.has(id)));
    for (const sk of enabledSkills) {
      if (trimmed.includes(`/${sk.name}`)) {
        matchedSkills.add(sk.id);
      }
    }

    return {
      content,
      resolvedMentionIds: Array.from(matchedMentions),
      resolvedSkillIds: Array.from(matchedSkills),
    };
  }

  async function handlePrimarySubmit(): Promise<void> {
    if (submitting) {
      return;
    }
    const payload = buildFinalPayloadText();
    if (payload === null) {
      return;
    }
    if (hasActiveRun) {
      await onQueue(payload.content, payload.resolvedMentionIds, payload.resolvedSkillIds);
    } else if (directorMode && channel.type === 'group') {
      await onSendDirector(payload.content, directorTriggerTurnLoop);
    } else {
      await onSendMessage(payload.content, payload.resolvedMentionIds, payload.resolvedSkillIds);
    }
    setMentionedIds([]);
    setMentionedSkillIds([]);
    setCursorPosition(0);
  }

  async function handleSteerClick(): Promise<void> {
    if (submitting) {
      return;
    }
    const payload = buildFinalPayloadText();
    if (payload === null) {
      return;
    }
    await onSteer(payload.content);
    setMentionedIds([]);
    setMentionedSkillIds([]);
    setCursorPosition(0);
  }

  async function handleQueueClick(): Promise<void> {
    if (submitting) {
      return;
    }
    const payload = buildFinalPayloadText();
    if (payload === null) {
      return;
    }
    await onQueue(payload.content, payload.resolvedMentionIds, payload.resolvedSkillIds);
    setMentionedIds([]);
    setMentionedSkillIds([]);
    setCursorPosition(0);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (autocompleteItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveAutocompleteIndex((prev) => (prev + 1) % autocompleteItems.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveAutocompleteIndex(
          (prev) => (prev - 1 + autocompleteItems.length) % autocompleteItems.length,
        );
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const picked = autocompleteItems[activeAutocompleteIndex];
        if (picked !== undefined) {
          applyAutocomplete(picked);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setCursorPosition(0);
        return;
      }
    }

    if ((event.key === 'Enter' && !event.shiftKey) || (event.key === 'Enter' && (event.ctrlKey || event.metaKey))) {
      event.preventDefault();
      void handlePrimarySubmit();
    }
  }

  const isGitWorkspace = workspace?.kind === 'git' && workspace.repoPath !== null;
  const isFolderWorkspace = workspace?.kind === 'folder' && workspace.repoPath !== null;
  const isoLabel = vocab.isOffice
    ? '原地读写'
    : vocab.isVirtual
      ? '自由空间'
      : channel.isolationMode === 'worktree'
        ? 'Worktree'
        : 'Local';

  async function handleConfirmSilentGitInit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!isFolderWorkspace || workspace === null || gitInitSubmitting) {
      return;
    }
    const cleanBranch = gitInitBranch.trim();
    if (cleanBranch.length === 0) {
      setGitInitError('默认分支名称不能为空。');
      return;
    }
    setGitInitSubmitting(true);
    setGitInitError(null);
    try {
      const req: SilentGitInitRequestInput = { defaultBranch: cleanBranch };
      if (onSilentGitInit !== undefined) {
        await onSilentGitInit(workspace.id, req);
      } else {
        await useAppStore.getState().silentGitInit(workspace.id, req);
      }
      setGitInitConfirmOpen(false);
      useAppStore
        .getState()
        .pushNotification(
          'success',
          '已开启并发隔离保护',
          `工作空间「${workspace.name}」已初始化 Git 仓库 (${cleanBranch})，现已解锁 Local / Worktree 切换。`,
        );
    } catch (err) {
      setGitInitError(err instanceof Error ? err.message : '静默初始化 Git 仓库失败。');
    } finally {
      setGitInitSubmitting(false);
    }
  }

  const effectiveModel = channel.sessionModelOverride ?? activeRole?.model ?? null;
  const effectiveEffort = channel.sessionEffortOverride ?? activeRole?.reasoningEffort ?? null;
  const shortModel = shortModelLabel(effectiveModel);

  const placeholder = directorMode
    ? '输入场外导演指令（将注入各席位上下文，不直接作为台词回复）…'
    : channel.type === 'group'
      ? '向评审室发送消息（@ 提及角色、/ 调用技能，Enter 发送）…'
      : vocab.isOffice
        ? '输入文档协同或修订要求（Enter 发送）…'
        : activeRole?.canDelegate === false
          ? `直连 ${activeRole.displayName}（跳过规划器零开销执行）…`
          : `向 ${activeRole?.displayName ?? '主控角色'} 下达任务（按复杂度自动直答或委派）…`;

  return (
    <div id="composer-mount" className="composer-wrap">
      <div className="composer-frame">
        <ScenarioReceiptRail
          activeScenario={activeScenario}
          receipt={activeReceipt}
          activeRole={activeRole}
          hasActiveRun={hasActiveRun}
          onOpenSettings={onOpenSettings}
          onDetachScenario={() => {
            onSelectScenario(null);
            void onUpdateChannel({ activeScenarioId: null });
          }}
        />

        {autocompleteItems.length > 0 && trigger !== null ? (
          <div
            className="mention-popover"
            role="listbox"
            aria-label={trigger.kind === 'mention' ? '提及智能体' : '插入技能'}
          >
            {autocompleteItems.map((item, index) => {
              const isActive = index === activeAutocompleteIndex;
              if (item.kind === 'mention') {
                return (
                  <button
                    key={item.agent.id}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={`mention-item${isActive ? ' active' : ''}`}
                    onClick={() => applyAutocomplete(item)}
                  >
                    <span>@{item.agent.displayName}</span>
                    <Badge adapterId={item.agent.adapterId}>{item.agent.adapterId}</Badge>
                  </button>
                );
              }
              return (
                <button
                  key={item.skill.id}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  className={`mention-item${isActive ? ' active' : ''}`}
                  onClick={() => applyAutocomplete(item)}
                >
                  <span className="mono">/{item.skill.name}</span>
                  <span className="text-xs text-muted">{item.skill.description}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {composerError !== null ? (
          <div role="alert" className="form-error">
            {composerError}
          </div>
        ) : null}

        {channel.type === 'planner' &&
        !rosterAgents.some(
          (a) => a.enabled && a.canDelegate && supportsPlannerMcp(a.adapterId),
        ) ? (
          <div role="status" className="status-banner warning row-between">
            <span className="row-sm text-sm">
              <AlertTriangle size={14} strokeWidth={1.5} />
              <span>当前无可用的主策划智能体，请先启用支持规划委派的智能体后再发起规划任务。</span>
            </span>
            <Button size="sm" variant="ghost" onClick={() => onOpenSettings('roster')}>
              <span>配置智能体</span>
            </Button>
          </div>
        ) : null}

        {openPop === 'isolation' && isGitWorkspace ? (
          <div className="mention-popover" role="menu" aria-label="切换隔离模式">
            <div className="pop-section-title">运行目录与隔离方式</div>
            <button
              type="button"
              className={`pop-item${channel.isolationMode === 'worktree' ? ' is-selected' : ''}`}
              onClick={() => {
                setOpenPop(null);
                void onUpdateChannel({ isolationMode: 'worktree' });
              }}
            >
              <div>
                <div style={{ fontWeight: 500 }}>Worktree 隔离工作树</div>
                <div className="muted text-xs">Detached HEAD 隔离 · 自动同步 .worktreeinclude</div>
              </div>
              {channel.isolationMode === 'worktree' ? <Check size={14} strokeWidth={1.5} /> : null}
            </button>
            <button
              type="button"
              className={`pop-item${channel.isolationMode === 'local' ? ' is-selected' : ''}`}
              onClick={() => {
                setOpenPop(null);
                void onUpdateChannel({ isolationMode: 'local' });
              }}
            >
              <div>
                <div style={{ fontWeight: 500 }}>Local 原地目录直改</div>
                <div className="muted text-xs">直接编辑当前仓库工作区</div>
              </div>
              {channel.isolationMode === 'local' ? <Check size={14} strokeWidth={1.5} /> : null}
            </button>
          </div>
        ) : null}

        {openPop === 'scenario' ? (
          <div className="mention-popover" role="menu" aria-label="选择业务场景">
            <div className="pop-section-title">业务场景动态运行态配置叠加</div>
            <button
              type="button"
              className={`pop-item${activeScenario === null ? ' is-selected' : ''}`}
              onClick={() => {
                onSelectScenario(null);
                setOpenPop(null);
                void onUpdateChannel({ activeScenarioId: null });
              }}
            >
              <span>未启用业务场景</span>
              {activeScenario === null ? <Check size={14} strokeWidth={1.5} /> : null}
            </button>
            {scenarios.map((sc) => (
              <button
                key={sc.id}
                type="button"
                className={`pop-item${activeScenario?.id === sc.id ? ' is-selected' : ''}`}
                onClick={() => {
                  onSelectScenario(sc.id);
                  setOpenPop(null);
                  void onUpdateChannel({ activeScenarioId: sc.id });
                }}
              >
                <span>{sc.name}</span>
                {activeScenario?.id === sc.id ? <Check size={14} strokeWidth={1.5} /> : null}
              </button>
            ))}
            <div className="pop-divider" />
            <button
              type="button"
              className="pop-item accent-text"
              onClick={() => {
                setOpenPop(null);
                onOpenSettings('scenarios');
              }}
            >
              <span>管理业务场景</span>
              <ArrowRight size={14} strokeWidth={1.5} />
            </button>
          </div>
        ) : null}

        {openPop === 'role' ? (
          <div
            className="mention-popover"
            style={{ left: 'auto', right: 0, width: 'min(420px, 100%)', maxHeight: '360px' }}
            role="menu"
            aria-label="选择角色与会话模型"
          >
            <div className="pop-section-title">主控委派角色 (canDelegate) · 自动分级调度</div>
            {orchestrators.map((agent) => {
              const selected = activeRole?.id === agent.id;
              return (
                <button
                  key={agent.id}
                  type="button"
                  className={`pop-item${selected ? ' is-selected' : ''}`}
                  onClick={() => {
                    setOpenPop(null);
                    void onUpdateChannel(
                      channel.type === 'planner'
                        ? {
                            defaultRoleId: agent.id,
                            plannerAgentId: agent.id,
                            sessionModelOverride: null,
                            sessionEffortOverride: null,
                          }
                        : {
                            defaultRoleId: agent.id,
                            sessionModelOverride: null,
                            sessionEffortOverride: null,
                          },
                    );
                  }}
                >
                  <span className="flex-row">
                    <span className="monogram monogram--orchestrator monogram--sm">
                      {agent.monogram ?? agent.displayName.slice(0, 2).toUpperCase()}
                    </span>
                    <span>
                      <div>{agent.displayName}</div>
                      <div className="muted mono text-xs">
                        {agent.adapterId}
                        {agent.model ? ` · ${agent.model}` : ''}
                      </div>
                    </span>
                  </span>
                  {selected ? <Check size={14} strokeWidth={1.5} /> : null}
                </button>
              );
            })}

            {specialists.length > 0 ? (
              <>
                <div className="pop-divider" />
                <div className="pop-section-title">专项直连角色 · 跳过规划器零开销执行</div>
                {specialists.map((agent) => {
                  const selected = activeRole?.id === agent.id;
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      className={`pop-item${selected ? ' is-selected' : ''}`}
                      onClick={() => {
                        setOpenPop(null);
                        void onUpdateChannel(
                          channel.type === 'planner'
                            ? {
                                defaultRoleId: agent.id,
                                plannerAgentId: null,
                                sessionModelOverride: null,
                                sessionEffortOverride: null,
                              }
                            : {
                                defaultRoleId: agent.id,
                                sessionModelOverride: null,
                                sessionEffortOverride: null,
                              },
                        );
                      }}
                    >
                      <span className="flex-row">
                        <span className="monogram monogram--specialist monogram--sm">
                          {agent.monogram ?? agent.displayName.slice(0, 2).toUpperCase()}
                        </span>
                        <span>
                          <div>{agent.displayName}</div>
                          <div className="muted mono text-xs">
                            {agent.adapterId}
                            {agent.model ? ` · ${agent.model}` : ''}
                          </div>
                        </span>
                      </span>
                      {selected ? <Check size={14} strokeWidth={1.5} /> : null}
                    </button>
                  );
                })}
              </>
            ) : null}

            {activeRole !== undefined ? (
              <>
                <div className="pop-divider" />
                <div className="pop-section-title">
                  本会话模型与推理覆盖（{activeRole.adapterId}）
                </div>
                <div className="stack-sm" style={{ padding: '4px 8px' }}>
                  <select
                    id="select-session-model"
                    aria-label="本会话模型覆盖"
                    className="filter-select"
                    value={channel.sessionModelOverride ?? ''}
                    onChange={(e) => {
                      const next = e.target.value.trim();
                      void onUpdateChannel({
                        sessionModelOverride: next.length > 0 ? next : null,
                      });
                    }}
                  >
                    <option value="">
                      跟随角色默认 ({activeRole.model ?? '驱动默认'})
                    </option>
                    {availableModels.map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {modelId}
                      </option>
                    ))}
                  </select>

                  {activeEngineProbe?.supportsManualModel !== false ? (
                    <div className="grid-input-action">
                      <input
                        aria-label="手动指定模型标识"
                        className="input mono"
                        style={{ height: '30px' }}
                        placeholder="手动输入模型 ID（回车或点击应用）"
                        value={customModelDraft}
                        onChange={(e) => setCustomModelDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) {
                            return;
                          }
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            e.stopPropagation();
                            const trimmed = customModelDraft.trim();
                            setOpenPop(null);
                            void onUpdateChannel({
                              sessionModelOverride: trimmed.length > 0 ? trimmed : null,
                            });
                          }
                        }}
                      />
                      <Button
                        size="sm"
                        onClick={() => {
                          const trimmed = customModelDraft.trim();
                          setOpenPop(null);
                          void onUpdateChannel({
                            sessionModelOverride: trimmed.length > 0 ? trimmed : null,
                          });
                        }}
                      >
                        应用
                      </Button>
                    </div>
                  ) : null}

                  <div className="flex-between">
                    <span className="muted text-xs">推理强度</span>
                    <div className="segmented" role="group" aria-label="本会话推理强度覆盖">
                      {supportedEfforts.map((ef) => (
                        <button
                          key={ef}
                          type="button"
                          className="segmented-btn"
                          aria-pressed={effectiveEffort === ef}
                          onClick={() => {
                            void onUpdateChannel({
                              sessionEffortOverride:
                                channel.sessionEffortOverride === ef ? null : ef,
                            });
                          }}
                        >
                          {ef}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </>
            ) : null}

            <div className="pop-divider" />
            <button
              type="button"
              className="pop-item accent-text"
              onClick={() => {
                setOpenPop(null);
                onOpenSettings('roster');
              }}
            >
              <span>管理角色工坊</span>
              <ArrowRight size={14} strokeWidth={1.5} />
            </button>
          </div>
        ) : null}

        <div className="composer-box">
          {anchors.length > 0 ? (
            <div className="composer-anchors" aria-label="行级批注返工锚点">
              {anchors.map((a) => (
                <span key={a.id} className="anchor-pill">
                  <span className="mono">
                    {splitPathBase(a.filePath)}:L{a.lineNo}
                  </span>
                  <span>{a.comment}</span>
                  <button
                    type="button"
                    aria-label="移除批注"
                    onClick={() => onRemoveAnchor(a.id)}
                  >
                    <X size={14} strokeWidth={1.5} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          <textarea
            id="composer-input"
            ref={composerRef}
            aria-label="消息输入框"
            readOnly={submitting}
            className="composer-textarea"
            rows={2}
            placeholder={placeholder}
            value={draft}
            onChange={(e) => {
              onChangeDraft(e.target.value);
              setCursorPosition(e.target.selectionStart ?? e.target.value.length);
            }}
            onClick={(e) => {
              setCursorPosition(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
            }}
            onKeyDown={handleKeyDown}
          />

          <div className="composer-footer">
            <div className="composer-capsules">
              {isGitWorkspace ? (
                <button
                  type="button"
                  className="capsule-btn"
                  onClick={() => setOpenPop((p) => (p === 'isolation' ? null : 'isolation'))}
                >
                  {channel.isolationMode === 'worktree' ? (
                    <GitBranch size={14} strokeWidth={1.5} />
                  ) : (
                    <Folder size={14} strokeWidth={1.5} />
                  )}
                  <span>{isoLabel}</span>
                  <ChevronDown size={14} strokeWidth={1.5} />
                </button>
              ) : (
                <>
                  <span className="capsule-btn" role="status" aria-label={isoLabel}>
                    <Folder size={14} strokeWidth={1.5} />
                    <span>{isoLabel}</span>
                  </span>
                  {isFolderWorkspace ? (
                    <button
                      type="button"
                      className="capsule-btn"
                      aria-haspopup="dialog"
                      aria-expanded={gitInitConfirmOpen}
                      onClick={() => {
                        setOpenPop(null);
                        setGitInitError(null);
                        setGitInitBranch('main');
                        setGitInitConfirmOpen(true);
                      }}
                    >
                      <GitBranch size={14} strokeWidth={1.5} />
                      <span>开启并发隔离保护 (静默 git init)</span>
                    </button>
                  ) : null}
                </>
              )}

              <button
                type="button"
                className={`capsule-btn${activeScenario !== null ? ' is-active' : ''}`}
                onClick={() => setOpenPop((p) => (p === 'scenario' ? null : 'scenario'))}
              >
                <Layers size={14} strokeWidth={1.5} />
                <span>{activeScenario !== null ? '切换场景' : '挂载场景'}</span>
                <ChevronDown size={14} strokeWidth={1.5} />
              </button>

              {channel.type === 'group' ? (
                <button
                  type="button"
                  className={`capsule-btn${directorMode ? ' is-active' : ''}`}
                  aria-pressed={directorMode}
                  onClick={() => onSetDirectorMode(!directorMode)}
                >
                  <Clapperboard size={14} strokeWidth={1.5} />
                  <span>{directorMode ? '导演: 开' : '导演指令'}</span>
                </button>
              ) : null}
            </div>

            <div className="composer-capsules">
              {activeRole !== undefined ? (
                <button
                  type="button"
                  className="capsule-btn"
                  onClick={() => setOpenPop((p) => (p === 'role' ? null : 'role'))}
                >
                  <span
                    className={`monogram monogram--sm ${activeRole.canDelegate ? 'monogram--orchestrator' : 'monogram--specialist'}`}
                  >
                    {activeRole.monogram ?? activeRole.displayName.slice(0, 2).toUpperCase()}
                  </span>
                  <span className="capsule-role-label">{activeRole.displayName}</span>
                  {shortModel ? (
                    <span className="capsule-model-label">{shortModel}</span>
                  ) : null}
                  {effectiveEffort ? (
                    <span className="capsule-model-label">· {effectiveEffort}</span>
                  ) : null}
                  <ChevronDown size={14} strokeWidth={1.5} />
                </button>
              ) : null}

              {hasActiveRun ? (
                <>
                  <Button
                    size="sm"
                    loading={submitting}
                    disabled={draft.trim().length === 0}
                    title="立即注入盘中纠偏"
                    onClick={() => {
                      void handleSteerClick();
                    }}
                  >
                    <CornerDownLeft size={14} strokeWidth={1.5} />
                    <span>纠偏</span>
                  </Button>
                  <Button
                    size="sm"
                    loading={submitting}
                    disabled={draft.trim().length === 0}
                    title="本轮结束后顺序执行"
                    onClick={() => {
                      void handleQueueClick();
                    }}
                  >
                    <ListPlus size={14} strokeWidth={1.5} />
                    <span>排队</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    loading={submitting}
                    title="中止当前运行并清空队列"
                    onClick={() => {
                      void onAbort();
                    }}
                  >
                    <Square size={14} strokeWidth={1.5} />
                    <span>中止</span>
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  loading={submitting}
                  disabled={draft.trim().length === 0}
                  onClick={() => {
                    void handlePrimarySubmit();
                  }}
                >
                  <Send size={14} strokeWidth={1.5} />
                  <span>{directorMode ? '注入' : '发送'}</span>
                </Button>
              )}
            </div>
          </div>
        </div>

        {directorMode && channel.type === 'group' ? (
          <label className="checkbox-label text-xs">
            <input
              type="checkbox"
              checked={directorTriggerTurnLoop}
              onChange={(e) => setDirectorTriggerTurnLoop(e.target.checked)}
            />
            <span>注入后立即触发下一轮讨论</span>
          </label>
        ) : null}
      </div>

      <Modal
        open={gitInitConfirmOpen && isFolderWorkspace}
        onClose={() => {
          if (!gitInitSubmitting) {
            setGitInitConfirmOpen(false);
          }
        }}
        title="开启并发隔离保护 (静默 git init)"
        subtitle={workspace?.name}
        maxWidth={520}
      >
        <form className="stack-md" onSubmit={(e) => void handleConfirmSilentGitInit(e)}>
          <div className="text-sm text-secondary">
            将在目录 <code className="mono">{workspace?.repoPath}</code> 中初始化本地 Git 仓库并生成初始基线提交，
            用于支持多智能体 Detached HEAD 隔离工作树（<code>Local | Worktree</code>）。
            此操作不会覆盖或删除现有文件，并将清理该目录原有的文件夹快照基线标记。
          </div>

          <div className="field">
            <label htmlFor="git-init-branch-input">默认基准分支名称</label>
            <input
              id="git-init-branch-input"
              type="text"
              value={gitInitBranch}
              onChange={(e) => setGitInitBranch(e.target.value)}
              placeholder="main"
              disabled={gitInitSubmitting}
            />
          </div>

          {gitInitError !== null ? (
            <div className="form-error" role="alert">
              {gitInitError}
            </div>
          ) : null}

          <div className="row-end">
            <Button
              variant="ghost"
              disabled={gitInitSubmitting}
              onClick={() => setGitInitConfirmOpen(false)}
            >
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={gitInitSubmitting}
              disabled={gitInitSubmitting || gitInitBranch.trim().length === 0}
            >
              <GitBranch size={14} strokeWidth={1.5} />
              <span>确认初始化并开启隔离</span>
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
