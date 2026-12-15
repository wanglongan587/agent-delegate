import {
  type AdapterId,
  type Channel,
  type ChannelMember,
  type DriversModelsResponse,
  type ReasoningEffort,
  type RosterAgent,
  type Skill,
  type UpdateChannelRequest,
} from '@agent-delegate/shared';
import {
  ArrowRight,
  AtSign,
  Check,
  ChevronDown,
  CircleAlert,
  CornerDownLeft,
  ListPlus,
  Send,
  SlidersHorizontal,
  Square,
} from 'lucide-react';
import {
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type AutocompleteItem,
  applyAutocompleteReplacement,
  defaultEffortsForAdapter,
  detectAutocompleteTrigger,
  resolveMentionsFromText,
  resolveSkillsFromText,
  shortModelLabel,
} from '../../lib/composer-parser.js';
import {
  adapterDisplayName,
  defaultModelForEngine,
  engineAvailabilityDetail,
  engineAvailabilityLabel,
  getEngineAvailability,
  selectAvailableEngine,
} from '../../lib/engine-availability.js';
import { formatModShortcut } from '../../lib/platform.js';
import type { ChannelQueueKnowledge } from '../../stores/chat-store.js';
import type { SettingsSection } from '../../stores/types.js';
import type { ComposerActionItem } from '../ui/ComposerShell.js';
import {
  isElementFocusable,
  isNodeLike,
  registerOverlayLayer,
} from '../ui/dialog-a11y.js';
import {
  Button,
  ComposerShell,
  Modal,
  PillSelect,
  Popover,
} from '../ui/index.js';

export interface ComposerSubmitOutcome {
  readonly ok: boolean;
  readonly shouldClearReferences?: boolean;
}

export interface UnifiedComposerProps {
  readonly channel: Channel;
  readonly activeRole: RosterAgent | undefined;
  readonly rosterAgents: readonly RosterAgent[];
  readonly members: readonly ChannelMember[];
  readonly skills: readonly Skill[];
  readonly driversModels: DriversModelsResponse | null;
  readonly draft: string;
  readonly hasActiveRun: boolean;
  readonly queueKnowledge?: ChannelQueueKnowledge;
  readonly queuedCount?: number;
  readonly queuedCountUnknown?: boolean;
  readonly submitting: boolean;
  readonly aborting?: boolean;
  readonly composerError: string | null;
  readonly composerNotice?: string | null;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly onChangeDraft: (draft: string) => void;
  readonly onUpdateChannel: (patch: UpdateChannelRequest) => Promise<void>;
  readonly onOpenSettings: (
    section: SettingsSection,
    options?: { readonly adapterId?: AdapterId },
  ) => void;
  readonly onSendMessage: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
  ) => Promise<ComposerSubmitOutcome | void>;
  readonly onQueue: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
  ) => Promise<ComposerSubmitOutcome | void>;
  /** 运行中 Mod+Enter 插话（steer）；空闲时 Mod+Enter 等同发送。 */
  readonly onSteer: (prompt: string) => Promise<ComposerSubmitOutcome | void>;
  readonly onAbort: () => Promise<boolean | void>;
}

const EFFORT_LABELS: Readonly<Record<ReasoningEffort, string>> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
};

export function UnifiedComposer({
  channel,
  activeRole,
  rosterAgents,
  members,
  skills,
  driversModels,
  draft,
  hasActiveRun,
  queueKnowledge,
  queuedCount = 0,
  queuedCountUnknown = false,
  submitting,
  aborting = false,
  composerError,
  composerNotice = null,
  composerRef,
  onChangeDraft,
  onUpdateChannel,
  onOpenSettings,
  onSendMessage,
  onQueue,
  onSteer,
  onAbort,
}: UnifiedComposerProps): ReactElement {
  const [cursorPosition, setCursorPosition] = useState(0);
  const [mentionedIds, setMentionedIds] = useState<readonly string[]>([]);
  const [mentionedSkillIds, setMentionedSkillIds] = useState<readonly string[]>([]);
  const [activeAutocompleteIndex, setActiveAutocompleteIndex] = useState(0);
  const [rolePopOpen, setRolePopOpen] = useState(false);
  const [runActionsOpen, setRunActionsOpen] = useState(false);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [stopAttemptedInModal, setStopAttemptedInModal] = useState(false);
  const [configurationSaving, setConfigurationSaving] = useState(false);
  const [configurationError, setConfigurationError] = useState<string | null>(null);
  const roleTriggerRef = useRef<HTMLButtonElement | null>(null);
  const roleMenuRef = useRef<HTMLDivElement | null>(null);
  const roleOpenFromKeyboardRef = useRef(false);
  const autocompleteOpenRef = useRef(false);

  const resolvedQueueKnowledge: ChannelQueueKnowledge = useMemo(() => {
    if (queueKnowledge !== undefined) {
      return queueKnowledge;
    }
    if (queuedCountUnknown) {
      return { kind: 'unknown', reason: 'missing', ...(queuedCount > 0 ? { minCount: queuedCount } : {}) };
    }
    if (queuedCount > 0) {
      return { kind: 'known_count', count: queuedCount };
    }
    return { kind: 'known_zero' };
  }, [queueKnowledge, queuedCount, queuedCountUnknown]);

  useEffect(() => {
    setRolePopOpen(false);
    setRunActionsOpen(false);
    setStopConfirmOpen(false);
    setStopAttemptedInModal(false);
    setMentionedIds([]);
    setMentionedSkillIds([]);
    setCursorPosition(0);
  }, [channel.id]);

  useEffect(() => {
    if (!hasActiveRun) {
      setRunActionsOpen(false);
      setStopConfirmOpen(false);
      setStopAttemptedInModal(false);
    }
  }, [hasActiveRun]);

  useEffect(() => {
    if (!rolePopOpen || typeof globalThis.document === 'undefined') {
      return;
    }
    const doc = roleTriggerRef.current?.ownerDocument ?? globalThis.document;
    const layer = registerOverlayLayer(doc, {
      kind: 'popover',
      getRootElement: () => roleMenuRef.current,
      baseZIndex: 45,
    });

    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      if (event.key !== 'Escape') {
        return;
      }
      // Preserve @ / / autocomplete Escape priority when focus is in the composer input
      if (autocompleteOpenRef.current && doc.activeElement === composerRef.current) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setRolePopOpen(false);
      if (isElementFocusable(roleTriggerRef.current)) {
        roleTriggerRef.current.focus();
      }
    };
    const onPointerDown = (event: globalThis.MouseEvent): void => {
      if (!layer.isTopmost()) {
        return;
      }
      const target = event.target;
      if (!isNodeLike(target)) {
        return;
      }
      if (
        roleMenuRef.current?.contains(target) ||
        roleTriggerRef.current?.contains(target)
      ) {
        return;
      }
      setRolePopOpen(false);
    };
    doc.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('mousedown', onPointerDown);
    return () => {
      doc.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('mousedown', onPointerDown);
      layer.dispose();
    };
  }, [rolePopOpen, composerRef]);

  useEffect(() => {
    if (!rolePopOpen || !roleOpenFromKeyboardRef.current) {
      return;
    }
    roleOpenFromKeyboardRef.current = false;
    globalThis.requestAnimationFrame?.(() => {
      roleMenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    });
  }, [rolePopOpen]);

  const rosterMap = useMemo(() => {
    const map = new Map<string, RosterAgent>();
    for (const agent of rosterAgents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [rosterAgents]);

  const enabledAgents = useMemo(() => rosterAgents.filter((a) => a.enabled), [rosterAgents]);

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

  const enabledSkills = useMemo(() => skills.filter((sk) => sk.enabled !== false), [skills]);

  useEffect(() => {
    const trimmed = draft.trim();
    setMentionedIds((prev) => {
      if (prev.length === 0) {
        return prev;
      }
      const present = new Set(
        resolveMentionsFromText(trimmed, mentionCandidates, prev, channel.type === 'group'),
      );
      const next = prev.filter((id) => present.has(id));
      return next.length === prev.length ? prev : next;
    });
    setMentionedSkillIds((prev) => {
      if (prev.length === 0) {
        return prev;
      }
      const present = new Set(resolveSkillsFromText(trimmed, enabledSkills, prev));
      const next = prev.filter((id) => present.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [draft, mentionCandidates, enabledSkills, channel.type]);

  const trigger = detectAutocompleteTrigger(draft, cursorPosition);

  const autocompleteItems: readonly AutocompleteItem[] = useMemo(() => {
    if (trigger === null) {
      return [];
    }
    const q = trigger.query.toLowerCase();
    if (trigger.kind === 'mention') {
      const agentItems: AutocompleteItem[] = mentionCandidates
        .filter(
          (a) =>
            a.displayName.toLowerCase().includes(q) || a.id.toLowerCase().includes(q),
        )
        .slice(0, 8)
        .map((agent) => ({ kind: 'mention' as const, agent }));

      const includeEveryone =
        channel.type === 'group' &&
        (q.length === 0 || '所有人'.includes(q) || 'everyone'.includes(q) || 'all'.includes(q));

      return includeEveryone ? [{ kind: 'everyone' as const }, ...agentItems] : agentItems;
    }
    return skills
      .filter(
        (s) =>
          s.enabled !== false &&
          (s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)),
      )
      .slice(0, 8)
      .map((skill) => ({ kind: 'skill' as const, skill }));
  }, [trigger, mentionCandidates, skills, channel.type]);

  autocompleteOpenRef.current = autocompleteItems.length > 0;

  useEffect(() => {
    setActiveAutocompleteIndex(0);
  }, [trigger?.kind, trigger?.query]);

  const activeAdapterId = channel.sessionAdapterOverride ?? activeRole?.adapterId ?? null;
  const activeEngineProbe = useMemo(() => {
    if (activeAdapterId === null || !driversModels) {
      return undefined;
    }
    return driversModels.engines.find((e) => e.adapterId === activeAdapterId);
  }, [activeAdapterId, driversModels]);
  const activeAvailability =
    activeEngineProbe !== undefined ? getEngineAvailability(activeEngineProbe) : null;
  const engineUnavailable = activeAvailability !== null && !activeAvailability.usable;
  const recoveryEngine =
    engineUnavailable && driversModels !== null
      ? selectAvailableEngine(driversModels.engines, activeAdapterId)
      : null;

  const availableModels: readonly string[] = useMemo(() => {
    const models = activeEngineProbe?.models ?? [];
    const roleModel =
      activeRole !== undefined && activeRole.adapterId === activeAdapterId
        ? activeRole.model
        : null;
    const current =
      channel.sessionModelOverride ?? roleModel ?? defaultModelForEngine(activeEngineProbe);
    if (current && !models.includes(current)) {
      return [current, ...models];
    }
    return models;
  }, [
    activeEngineProbe,
    channel.sessionModelOverride,
    activeRole?.model,
    activeRole?.adapterId,
    activeAdapterId,
  ]);

  const supportedEfforts: readonly ReasoningEffort[] = useMemo(() => {
    if (activeEngineProbe !== undefined) {
      return activeEngineProbe.supportedEfforts;
    }
    if (activeRole !== undefined && activeAdapterId !== null) {
      return defaultEffortsForAdapter(activeAdapterId);
    }
    return ['low', 'medium', 'high'];
  }, [activeEngineProbe, activeRole, activeAdapterId]);

  function applyAutocomplete(item: AutocompleteItem): void {
    if (trigger === null) {
      return;
    }
    const { nextText, nextCursor } = applyAutocompleteReplacement(draft, trigger, item);
    onChangeDraft(nextText);
    setCursorPosition(nextCursor);
    if (item.kind === 'everyone') {
      const allIds = mentionCandidates.map((a) => a.id);
      setMentionedIds((prev) => Array.from(new Set([...prev, ...allIds])));
    } else if (item.kind === 'mention' && !mentionedIds.includes(item.agent.id)) {
      setMentionedIds((prev) => [...prev, item.agent.id]);
    } else if (item.kind === 'skill' && !mentionedSkillIds.includes(item.skill.id)) {
      setMentionedSkillIds((prev) => [...prev, item.skill.id]);
    }
    globalThis.queueMicrotask?.(() => {
      const el = composerRef.current;
      if (el !== null) {
        el.focus();
        try {
          el.setSelectionRange(nextCursor, nextCursor);
        } catch {
          // ignore selection errors in non-visual DOMs
        }
      }
    });
  }

  function insertGroupMention(agentId: string): void {
    if (agentId === '__everyone__') {
      const prefix = '@所有人 ';
      const next = draft.startsWith(prefix) ? draft : `${prefix}${draft}`;
      onChangeDraft(next);
      setCursorPosition(next.length);
      setMentionedIds((prev) =>
        Array.from(new Set([...prev, ...mentionCandidates.map((a) => a.id)])),
      );
      composerRef.current?.focus();
      return;
    }
    const agent = mentionCandidates.find((a) => a.id === agentId);
    if (agent === undefined) {
      return;
    }
    const prefix = `@${agent.displayName} `;
    const next = draft.startsWith(prefix) ? draft : `${prefix}${draft}`;
    onChangeDraft(next);
    setCursorPosition(next.length);
    setMentionedIds((prev) => (prev.includes(agent.id) ? prev : [...prev, agent.id]));
    composerRef.current?.focus();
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
    const resolvedMentionIds = resolveMentionsFromText(
      trimmed,
      mentionCandidates,
      mentionedIds,
      channel.type === 'group',
    );
    const resolvedSkillIds = resolveSkillsFromText(trimmed, enabledSkills, mentionedSkillIds);
    return {
      content: trimmed,
      resolvedMentionIds,
      resolvedSkillIds,
    };
  }

  function applyPostSubmitCleanup(outcome: ComposerSubmitOutcome | void): void {
    if (outcome === undefined || (outcome.ok && outcome.shouldClearReferences !== false)) {
      setMentionedIds([]);
      setMentionedSkillIds([]);
      setCursorPosition(0);
    }
  }

  async function updateConfiguration(patch: UpdateChannelRequest): Promise<boolean> {
    if (configurationSaving) {
      return false;
    }
    setConfigurationSaving(true);
    setConfigurationError(null);
    try {
      await onUpdateChannel(patch);
      setRolePopOpen(false);
      return true;
    } catch (error) {
      setConfigurationError(error instanceof Error ? error.message : '会话配置保存失败，请重试。');
      return false;
    } finally {
      setConfigurationSaving(false);
    }
  }

  async function handlePrimarySubmit(): Promise<void> {
    if (submitting || engineUnavailable) {
      return;
    }
    const payload = buildFinalPayloadText();
    if (payload === null) {
      return;
    }
    try {
      const outcome = hasActiveRun
        ? await onQueue(payload.content, payload.resolvedMentionIds, payload.resolvedSkillIds)
        : await onSendMessage(
            payload.content,
            payload.resolvedMentionIds,
            payload.resolvedSkillIds,
          );
      applyPostSubmitCleanup(outcome);
    } catch {
      // Preserve draft & references on failure
    }
  }

  async function handleSteerSubmit(): Promise<void> {
    if (submitting || engineUnavailable) {
      return;
    }
    if (!hasActiveRun) {
      await handlePrimarySubmit();
      return;
    }
    const payload = buildFinalPayloadText();
    if (payload === null) {
      return;
    }
    setRunActionsOpen(false);
    try {
      const outcome = await onSteer(payload.content);
      applyPostSubmitCleanup(outcome);
    } catch {
      // Preserve draft & references on failure
    }
  }

  async function handleQueueClick(): Promise<void> {
    if (submitting || engineUnavailable) {
      return;
    }
    const payload = buildFinalPayloadText();
    if (payload === null) {
      return;
    }
    setRunActionsOpen(false);
    try {
      const outcome = await onQueue(
        payload.content,
        payload.resolvedMentionIds,
        payload.resolvedSkillIds,
      );
      applyPostSubmitCleanup(outcome);
    } catch {
      // Preserve draft & references on failure
    }
  }

  function handleStopButtonClick(): void {
    if (aborting) {
      return;
    }
    if (resolvedQueueKnowledge.kind !== 'known_zero') {
      setStopAttemptedInModal(false);
      setStopConfirmOpen(true);
      return;
    }
    void onAbort();
  }

  async function handleConfirmStop(): Promise<void> {
    if (aborting) {
      return;
    }
    setStopAttemptedInModal(true);
    const result = await onAbort();
    if (result !== false) {
      setStopConfirmOpen(false);
      setStopAttemptedInModal(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (autocompleteItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        setActiveAutocompleteIndex((prev) => (prev + 1) % autocompleteItems.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        setActiveAutocompleteIndex(
          (prev) => (prev - 1 + autocompleteItems.length) % autocompleteItems.length,
        );
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        const picked = autocompleteItems[activeAutocompleteIndex];
        if (picked !== undefined) {
          applyAutocomplete(picked);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setCursorPosition(0);
        return;
      }
    }

    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void handleSteerSubmit();
      return;
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handlePrimarySubmit();
    }
  }

  const effectiveModel =
    channel.sessionModelOverride ??
    (activeRole !== undefined && activeRole.adapterId === activeAdapterId
      ? activeRole.model
      : defaultModelForEngine(activeEngineProbe));
  const effectiveEffort =
    channel.sessionEffortOverride ??
    (activeRole !== undefined && activeRole.adapterId === activeAdapterId
      ? activeRole.reasoningEffort
      : (activeEngineProbe?.defaultEffort ?? null));
  const shortModel = shortModelLabel(effectiveModel);
  const hasDraftText = draft.trim().length > 0;
  const modEnterLabel = formatModShortcut('Enter');

  const placeholder =
    channel.type === 'group'
      ? hasActiveRun
        ? `运行中：Enter 排队，${modEnterLabel} 插话（@ 提及成员，Shift+Enter 换行）…`
        : '发送消息（@ 提及成员或 @所有人，Enter 发送，Shift+Enter 换行）…'
      : hasActiveRun
        ? `运行中：Enter 排队，${modEnterLabel} 插话（Shift+Enter 换行）…`
        : `向 ${activeRole?.displayName ?? '智能体'} 发送指令（Enter 发送，Shift+Enter 换行）…`;

  const autocompleteOverlay =
    autocompleteItems.length > 0 && trigger !== null ? (
      <div
        className="mention-popover"
        role="listbox"
        aria-label={trigger.kind === 'mention' ? '提及成员' : '插入技能'}
      >
        {autocompleteItems.map((item, index) => {
          const isActive = index === activeAutocompleteIndex;
          if (item.kind === 'everyone') {
            return (
              <button
                key="__everyone__"
                type="button"
                role="option"
                aria-selected={isActive}
                className={`mention-item${isActive ? ' active' : ''}`}
                onClick={() => applyAutocomplete(item)}
              >
                <span>@所有人</span>
                <span className="muted">通知群内全部成员</span>
              </button>
            );
          }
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
                <span className="muted mono">{adapterDisplayName(item.agent.adapterId)}</span>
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
              <span className="muted truncate">{item.skill.description}</span>
            </button>
          );
        })}
      </div>
    ) : null;

  const roleMenuOverlay =
    rolePopOpen && channel.type !== 'group' ? (
      <div
        ref={roleMenuRef}
        className="mention-popover composer-role-menu"
        role="menu"
        aria-label="选择智能体与本会话模型"
        onKeyDown={(event) => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            return;
          }
          const items = Array.from(
            roleMenuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
          );
          if (items.length === 0) {
            return;
          }
          event.preventDefault();
          const current = items.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? items.length - 1
                : current < 0
                  ? 0
                  : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
          items[next]?.focus();
        }}
      >
        <div className="pop-section-title">执行引擎（仅影响当前对话）</div>
        <div role="group" aria-label="选择执行引擎" className="engine-choice-list">
          {(driversModels?.engines ?? []).map((engine) => {
            const availability = getEngineAvailability(engine);
            const selected = activeAdapterId === engine.adapterId;
            const engineDefaultModel = defaultModelForEngine(engine);
            return (
              <button
                key={engine.adapterId}
                type="button"
                className={`pop-item engine-choice${selected ? ' is-selected' : ''}`}
                data-adapter-id={engine.adapterId}
                role="menuitemradio"
                aria-checked={selected}
                aria-pressed={selected}
                disabled={!availability.usable || configurationSaving}
                title={engineAvailabilityDetail(engine)}
                onClick={() => {
                  void updateConfiguration({
                    sessionAdapterOverride: engine.adapterId,
                    sessionModelOverride: defaultModelForEngine(engine),
                    sessionEffortOverride: engine.defaultEffort,
                  });
                }}
              >
                <span>
                  <div>{adapterDisplayName(engine.adapterId)}</div>
                  <div className="muted">
                    {engineAvailabilityLabel(availability.reason)}
                    {engineDefaultModel ? ` · ${engineDefaultModel}` : ''}
                  </div>
                </span>
                {selected ? <Check size={14} strokeWidth={1.5} /> : null}
              </button>
            );
          })}
        </div>

        <div className="pop-divider" />
        <div className="pop-section-title">选择智能体</div>
        {enabledAgents.map((agent) => {
          const selected = activeRole?.id === agent.id;
          return (
            <button
              key={agent.id}
              type="button"
              role="menuitem"
              className={`pop-item${selected ? ' is-selected' : ''}`}
              disabled={configurationSaving}
              onClick={() => {
                void updateConfiguration({
                  defaultRoleId: agent.id,
                  plannerAgentId: agent.id,
                  sessionAdapterOverride: null,
                  sessionModelOverride: null,
                  sessionEffortOverride: null,
                });
              }}
            >
              <span className="flex-row">
                <span>
                  <div>{agent.displayName}</div>
                  <div className="muted mono">
                    {agent.adapterId}
                    {agent.model ? ` · ${agent.model}` : ''}
                  </div>
                </span>
              </span>
              {selected ? <Check size={14} strokeWidth={1.5} /> : null}
            </button>
          );
        })}

        {activeRole !== undefined ? (
          <>
            <div className="pop-divider" />
            <div className="pop-section-title">
              本会话模型与推理强度（{adapterDisplayName(activeAdapterId ?? activeRole.adapterId)}）
            </div>
            <div className="stack-sm composer-role-menu__fields">
              <select
                id="select-session-model"
                aria-label="本会话模型覆盖"
                className="filter-select"
                value={channel.sessionModelOverride ?? ''}
                disabled={configurationSaving}
                onChange={(e) => {
                  const next = e.target.value.trim();
                  void updateConfiguration({
                    sessionModelOverride: next.length > 0 ? next : null,
                  });
                }}
              >
                <option value="">
                  跟随当前引擎默认 (
                  {defaultModelForEngine(activeEngineProbe) ?? activeRole.model ?? '引擎默认'})
                </option>
                {availableModels.map((modelId) => (
                  <option key={modelId} value={modelId}>
                    {modelId}
                  </option>
                ))}
              </select>

              <div className="flex-between">
                <span className="muted">推理强度</span>
                <div className="composer-effort-inline" role="group" aria-label="本会话推理强度覆盖">
                  {supportedEfforts.map((ef) => (
                    <button
                      key={ef}
                      type="button"
                      className={`composer-effort-btn${effectiveEffort === ef ? ' is-active' : ''}`}
                      aria-pressed={effectiveEffort === ef}
                      disabled={configurationSaving}
                      onClick={() => {
                        void updateConfiguration({
                          sessionEffortOverride: channel.sessionEffortOverride === ef ? null : ef,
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
        {configurationError !== null ? (
          <div className="form-error" role="alert">
            {configurationError}
          </div>
        ) : null}
        <button
          type="button"
          role="menuitem"
          className="pop-item accent-text"
          onClick={() => {
            setRolePopOpen(false);
            onOpenSettings('roster');
          }}
        >
          <span>管理智能体角色</span>
          <ArrowRight size={14} strokeWidth={1.5} />
        </button>
      </div>
    ) : null;

  const bannerNode =
    composerError !== null || composerNotice !== null || (engineUnavailable && activeEngineProbe !== undefined) ? (
      <div className="composer-banner-stack">
        {composerError !== null ? (
          <div role="alert" className="form-error">
            {composerError}
          </div>
        ) : null}

        {composerNotice !== null ? (
          <div role="status" className="composer-notice-bar">
            {composerNotice}
          </div>
        ) : null}

        {engineUnavailable && activeEngineProbe !== undefined ? (
          <section className="engine-recovery-banner" aria-label="执行引擎恢复" role="alert">
            <CircleAlert size={18} strokeWidth={1.5} className="shrink-0" />
            <div className="engine-recovery-copy">
              <strong>{adapterDisplayName(activeEngineProbe.adapterId)} 当前无法执行任务</strong>
              <span>{engineAvailabilityDetail(activeEngineProbe)}。草稿已保留，不会重复发送。</span>
            </div>
            <div className="row-xs shrink-0">
              {recoveryEngine !== null ? (
                <Button
                  size="sm"
                  variant="primary"
                  loading={configurationSaving}
                  onClick={() => {
                    void updateConfiguration({
                      sessionAdapterOverride: recoveryEngine.adapterId,
                      sessionModelOverride: defaultModelForEngine(recoveryEngine),
                      sessionEffortOverride: recoveryEngine.defaultEffort,
                    });
                  }}
                >
                  切换到 {adapterDisplayName(recoveryEngine.adapterId)}
                </Button>
              ) : null}
              <Button
                id="btn-composer-open-engines"
                size="sm"
                variant={recoveryEngine !== null ? 'ghost' : 'default'}
                onClick={() =>
                  onOpenSettings('engines', { adapterId: activeEngineProbe.adapterId })
                }
              >
                检查引擎
              </Button>
            </div>
          </section>
        ) : null}
      </div>
    ) : null;

  const footerActions: ComposerActionItem[] = [];

  // Slot 1: 角色与模型 (single/planner channel)
  if (channel.type !== 'group' && activeRole !== undefined) {
    const engineLabel = adapterDisplayName(activeAdapterId ?? activeRole.adapterId);
    const fullRoleTitle = `${activeRole.displayName} · ${engineLabel}${shortModel ? ` · ${shortModel}` : ''}`;
    footerActions.push({
      id: 'role-model',
      label: activeRole.displayName,
      priority: 'high',
      renderInline: () => (
        <button
          ref={roleTriggerRef}
          type="button"
          className="capsule-btn composer-role-trigger"
          aria-haspopup="menu"
          aria-expanded={rolePopOpen}
          title={fullRoleTitle}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              roleOpenFromKeyboardRef.current = true;
              setRolePopOpen(true);
            }
          }}
          onClick={(event) => {
            roleOpenFromKeyboardRef.current = event.detail === 0;
            setRolePopOpen((p) => !p);
          }}
        >
          <span className="capsule-role-label">{activeRole.displayName}</span>
          <span className="capsule-model-label">
            {shortModel ? `${engineLabel} · ${shortModel}` : engineLabel}
          </span>
          <ChevronDown size={14} strokeWidth={1.5} className="shrink-0" />
        </button>
      ),
    });
  }

  // Slot 2: 推理强度 (single) OR 群聊点名 (group)
  if (channel.type !== 'group' && activeRole !== undefined && supportedEfforts.length > 0) {
    const effortOptions = supportedEfforts.map((ef) => ({
      value: ef,
      label: `推理 ${EFFORT_LABELS[ef]}`,
      meta: ef,
    }));
    const currentEffortValue =
      effectiveEffort !== null && supportedEfforts.includes(effectiveEffort)
        ? effectiveEffort
        : supportedEfforts[0]!;
    footerActions.push({
      id: 'effort',
      label: '推理强度',
      priority: 'normal',
      renderInline: () => (
        <PillSelect
          ariaLabel="选择推理强度"
          value={currentEffortValue}
          options={effortOptions}
          disabled={configurationSaving}
          onChange={(nextEffort) => {
            void updateConfiguration({
              sessionEffortOverride: nextEffort as ReasoningEffort,
            });
          }}
        />
      ),
    });
  } else if (channel.type === 'group' && mentionCandidates.length > 0) {
    const groupMentionOptions = [
      { value: '__pick__', label: '点名成员', disabled: true },
      { value: '__everyone__', label: '@所有人', meta: '通知全部成员' },
      ...mentionCandidates.map((a) => ({
        value: a.id,
        label: `@${a.displayName}`,
        meta: adapterDisplayName(a.adapterId),
      })),
    ];
    footerActions.push({
      id: 'group-mention',
      label: '点名成员',
      priority: 'high',
      renderInline: () => (
        <PillSelect
          ariaLabel="群聊点名"
          value="__pick__"
          prefixIcon={<AtSign size={13} strokeWidth={1.5} />}
          options={groupMentionOptions}
          onChange={(picked) => {
            if (picked !== '__pick__') {
              insertGroupMention(picked);
            }
          }}
        />
      ),
    });
  }

  // Slot 3 (when running): 运行操作 Popover -> mouse-accessible 排队 & 插话 without shifting CTA
  if (hasActiveRun) {
    const canSubmitRunAction = hasDraftText && !submitting && !engineUnavailable;
    const disabledHint = engineUnavailable
      ? '当前引擎不可用，请先切换引擎'
      : submitting
        ? '正在提交上一条操作'
        : '请先输入指令内容';
    footerActions.push({
      id: 'run-actions',
      label: '运行操作',
      priority: 'high',
      renderInline: () => (
        <Popover
          open={runActionsOpen}
          onOpenChange={setRunActionsOpen}
          side="top"
          align="end"
          trigger={
            <button
              type="button"
              id="btn-composer-run-actions"
              className="btn btn--sm btn--ghost composer-run-actions-btn"
              aria-haspopup="menu"
              aria-expanded={runActionsOpen}
              title={`排队（Enter）或插话（${modEnterLabel}）`}
              onClick={() => setRunActionsOpen((prev) => !prev)}
            >
              <SlidersHorizontal size={14} strokeWidth={1.5} />
              <span>运行操作</span>
            </button>
          }
        >
          <div className="composer-run-menu" role="menu" aria-label="运行中操作">
            <button
              type="button"
              role="menuitem"
              className="pop-item"
              disabled={!canSubmitRunAction}
              title={canSubmitRunAction ? '本轮结束后顺序执行 (Enter)' : disabledHint}
              onClick={() => {
                void handleQueueClick();
              }}
            >
              <span className="composer-run-menu__item">
                <ListPlus size={14} strokeWidth={1.5} />
                <span>
                  <span className="composer-run-menu__label">排队</span>
                  <span className="composer-run-menu__meta muted">本轮结束后执行</span>
                </span>
              </span>
              <span className="kbd">Enter</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="pop-item"
              disabled={!canSubmitRunAction}
              title={
                canSubmitRunAction
                  ? `立即向当前回合插话 (${modEnterLabel})`
                  : disabledHint
              }
              onClick={() => {
                void handleSteerSubmit();
              }}
            >
              <span className="composer-run-menu__item">
                <CornerDownLeft size={14} strokeWidth={1.5} />
                <span>
                  <span className="composer-run-menu__label">插话</span>
                  <span className="composer-run-menu__meta muted">立即插入当前回合</span>
                </span>
              </span>
              <span className="kbd">{modEnterLabel}</span>
            </button>
          </div>
        </Popover>
      ),
    });
  }

  // Slot 4 (pinned Primary CTA): fixed width 发送 <-> 停止 for Zero-CLS
  const stopButtonTitle =
    resolvedQueueKnowledge.kind === 'known_count'
      ? `停止当前运行（将确认清空 ${resolvedQueueKnowledge.count} 条待发消息）`
      : resolvedQueueKnowledge.kind === 'unknown'
        ? '停止当前运行（待发队列状态未确认，将先确认）'
        : '停止当前运行';
  const stopConfirmCopy =
    resolvedQueueKnowledge.kind === 'known_count'
      ? `当前会话还有 ${resolvedQueueKnowledge.count} 条待发消息正在排队。停止运行会立即中止当前任务，并清空这 ${resolvedQueueKnowledge.count} 条待发消息。`
      : resolvedQueueKnowledge.kind === 'unknown' && resolvedQueueKnowledge.reason === 'pending_queue'
        ? `当前有排队请求尚未回执${resolvedQueueKnowledge.minCount ? `（已确认 ${resolvedQueueKnowledge.minCount} 条）` : ''}。停止运行会立即中止当前任务，并可能清空待发队列中的消息。`
        : resolvedQueueKnowledge.kind === 'unknown' && resolvedQueueKnowledge.reason === 'reconnected'
          ? `连接恢复后待发队列数量尚未重新同步${resolvedQueueKnowledge.minCount ? `（断线前已记录 ${resolvedQueueKnowledge.minCount} 条）` : ''}。停止运行会立即中止当前任务，并可能清空待发队列中的消息。`
          : `当前待发队列数量尚未确认${resolvedQueueKnowledge.kind === 'unknown' && resolvedQueueKnowledge.minCount ? `（本地可见 ${resolvedQueueKnowledge.minCount} 条）` : ''}。停止运行会立即中止当前任务，并可能清空待发队列中的消息。`;
  const stopConfirmActionLabel =
    resolvedQueueKnowledge.kind === 'known_count'
      ? `停止并清空 ${resolvedQueueKnowledge.count} 条待发消息`
      : '停止并可能清空待发队列';

  const primaryCta = hasActiveRun ? (
    <Button
      size="sm"
      variant="secondary"
      className="composer-primary-cta composer-stop-cta"
      loading={aborting}
      title={stopButtonTitle}
      onClick={handleStopButtonClick}
    >
      <Square size={14} strokeWidth={1.5} />
      <span>停止</span>
    </Button>
  ) : (
    <Button
      size="sm"
      variant="primary"
      className="composer-primary-cta"
      loading={submitting}
      disabled={!hasDraftText || engineUnavailable}
      title={
        engineUnavailable
          ? '当前引擎不可用，请先切换引擎'
          : !hasDraftText
            ? '请输入指令内容'
            : '发送消息 (Enter)'
      }
      onClick={() => {
        void handlePrimarySubmit();
      }}
    >
      <Send size={14} strokeWidth={1.5} />
      <span>发送</span>
    </Button>
  );

  return (
    <div id="composer-mount" className="composer-wrap">
      <div className="composer-frame">
        <ComposerShell
          banner={bannerNode}
          autocomplete={
            autocompleteOverlay !== null || roleMenuOverlay !== null ? (
              <>
                {autocompleteOverlay}
                {roleMenuOverlay}
              </>
            ) : undefined
          }
          actions={footerActions}
          primaryAction={primaryCta}
          maxPersistentActions={4}
          streaming={hasActiveRun}
          className="composer-shell-main"
        >
          <textarea
            id="composer-input"
            ref={composerRef}
            aria-label="消息输入框"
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
        </ComposerShell>
      </div>

      <Modal
        open={stopConfirmOpen}
        onClose={() => {
          if (!aborting) {
            setStopConfirmOpen(false);
            setStopAttemptedInModal(false);
          }
        }}
        title="确认停止当前运行"
        maxWidth={440}
        footer={
          <>
            <Button
              size="sm"
              disabled={aborting}
              onClick={() => {
                setStopConfirmOpen(false);
                setStopAttemptedInModal(false);
              }}
            >
              取消
            </Button>
            <Button
              size="sm"
              variant="danger"
              loading={aborting}
              onClick={() => {
                void handleConfirmStop();
              }}
            >
              {stopConfirmActionLabel}
            </Button>
          </>
        }
      >
        <p className="composer-stop-confirm-copy">{stopConfirmCopy}</p>
        {stopAttemptedInModal && composerError !== null ? (
          <div role="alert" className="form-error">
            {composerError}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
