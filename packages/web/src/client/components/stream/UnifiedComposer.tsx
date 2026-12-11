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
  Check,
  ChevronDown,
  CircleAlert,
  ListPlus,
  Send,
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
import type { SettingsSection } from '../../stores/types.js';
import {
  adapterDisplayName,
  defaultModelForEngine,
  engineAvailabilityDetail,
  engineAvailabilityLabel,
  getEngineAvailability,
  selectAvailableEngine,
} from '../../lib/engine-availability.js';
import { Badge, Button } from '../ui/index.js';

export interface UnifiedComposerProps {
  readonly channel: Channel;
  readonly activeRole: RosterAgent | undefined;
  readonly rosterAgents: readonly RosterAgent[];
  readonly members: readonly ChannelMember[];
  readonly skills: readonly Skill[];
  readonly driversModels: DriversModelsResponse | null;
  readonly draft: string;
  readonly hasActiveRun: boolean;
  readonly submitting: boolean;
  readonly composerError: string | null;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly onChangeDraft: (draft: string) => void;
  readonly onUpdateChannel: (patch: UpdateChannelRequest) => Promise<void>;
  readonly onOpenSettings: (section: SettingsSection) => void;
  readonly onSendMessage: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
  ) => Promise<void>;
  readonly onQueue: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
  ) => Promise<void>;
  /** 07 §5.1：运行中 ⌘Enter 插话（steer）；空闲时 ⌘Enter 等同发送。 */
  readonly onSteer: (prompt: string) => Promise<void>;
  readonly onAbort: () => Promise<void>;
}

interface AutocompleteTrigger {
  readonly kind: 'mention' | 'skill';
  readonly query: string;
  readonly startIndex: number;
  readonly endIndex: number;
}

type AutocompleteItem =
  | { readonly kind: 'everyone' }
  | { readonly kind: 'mention'; readonly agent: RosterAgent }
  | { readonly kind: 'skill'; readonly skill: Skill };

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

function isSafeMentionStart(content: string, atIndex: number): boolean {
  if (atIndex === 0) {
    return true;
  }
  return !/[A-Za-z0-9_]/.test(content[atIndex - 1] ?? '');
}

function isSafeSkillStart(content: string, slashIndex: number): boolean {
  if (slashIndex === 0) {
    return true;
  }
  return !/[A-Za-z0-9._:/\\-]/.test(content[slashIndex - 1] ?? '');
}

function isSafeTokenEnd(
  content: string,
  endIndex: number,
  token: string,
  extraAsciiBlock: string = '',
): boolean {
  if (endIndex >= content.length) {
    return true;
  }
  const next = content[endIndex] ?? '';
  if (next === '.' && endIndex + 1 < content.length) {
    const afterDot = content[endIndex + 1] ?? '';
    if (/[A-Za-z0-9_]/.test(afterDot) || (extraAsciiBlock.includes('/') && afterDot === '/')) {
      return false;
    }
  }
  const lastChar = token[token.length - 1] ?? '';
  if (/[A-Za-z0-9_-]/.test(lastChar)) {
    const blocked = extraAsciiBlock.includes('/') ? /[A-Za-z0-9_/-]/ : /[A-Za-z0-9_-]/;
    if (blocked.test(next)) {
      return false;
    }
  }
  return true;
}

function resolveMentionsFromText(
  content: string,
  candidates: readonly RosterAgent[],
  trackedIds: readonly string[],
  allowEveryone: boolean,
): readonly string[] {
  if (content.length === 0 || candidates.length === 0) {
    return [];
  }
  const trackedSet = new Set(trackedIds);
  const candidateById = new Set(candidates.map((c) => c.id));
  const resolved: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string): void => {
    if (candidateById.has(id) && !seen.has(id)) {
      seen.add(id);
      resolved.push(id);
    }
  };

  type TokenCand =
    | { readonly kind: 'everyone'; readonly tokenLower: string }
    | {
        readonly kind: 'agent';
        readonly tokenLower: string;
        readonly isId: boolean;
        readonly id: string;
      };

  const tokens: TokenCand[] = [];
  const quotedLookup = new Map<string, string>();
  if (allowEveryone) {
    tokens.push({ kind: 'everyone', tokenLower: '所有人' });
    tokens.push({ kind: 'everyone', tokenLower: 'everyone' });
  }
  for (const agent of candidates) {
    const nameLower = agent.displayName.trim().toLowerCase();
    const idLower = agent.id.trim().toLowerCase();
    if (nameLower.length > 0) {
      if (!quotedLookup.has(nameLower) || trackedSet.has(agent.id)) {
        quotedLookup.set(nameLower, agent.id);
      }
      tokens.push({ kind: 'agent', tokenLower: nameLower, isId: false, id: agent.id });
    }
    if (idLower.length > 0) {
      if (!quotedLookup.has(idLower) || trackedSet.has(agent.id)) {
        quotedLookup.set(idLower, agent.id);
      }
      tokens.push({ kind: 'agent', tokenLower: idLower, isId: true, id: agent.id });
    }
  }

  tokens.sort((a, b) => {
    if (b.tokenLower.length !== a.tokenLower.length) {
      return b.tokenLower.length - a.tokenLower.length;
    }
    if (a.kind !== b.kind) {
      return a.kind === 'everyone' ? -1 : 1;
    }
    if (a.kind === 'agent' && b.kind === 'agent') {
      const aTracked = trackedSet.has(a.id);
      const bTracked = trackedSet.has(b.id);
      if (aTracked !== bTracked) {
        return aTracked ? -1 : 1;
      }
      if (a.isId !== b.isId) {
        return a.isId ? -1 : 1;
      }
      return a.id.localeCompare(b.id);
    }
    return 0;
  });

  for (let i = 0; i < content.length; i += 1) {
    if (content[i] !== '@' || !isSafeMentionStart(content, i)) {
      continue;
    }
    if (content[i + 1] === '"') {
      const closeIdx = content.indexOf('"', i + 2);
      if (closeIdx > i + 2) {
        const inner = content.slice(i + 2, closeIdx).trim().toLowerCase();
        const quotedId = quotedLookup.get(inner);
        if (quotedId !== undefined) {
          addId(quotedId);
          i = closeIdx;
          continue;
        }
      }
    }
    for (const cand of tokens) {
      const endIdx = i + 1 + cand.tokenLower.length;
      if (endIdx > content.length) {
        continue;
      }
      const sliceLower = content.slice(i + 1, endIdx).toLowerCase();
      if (sliceLower === cand.tokenLower && isSafeTokenEnd(content, endIdx, cand.tokenLower)) {
        if (cand.kind === 'everyone') {
          for (const agent of candidates) {
            addId(agent.id);
          }
        } else {
          addId(cand.id);
        }
        i = endIdx - 1;
        break;
      }
    }
  }

  return resolved;
}

function resolveSkillsFromText(
  content: string,
  enabledSkills: readonly Skill[],
  trackedSkillIds: readonly string[],
): readonly string[] {
  if (content.length === 0 || enabledSkills.length === 0) {
    return [];
  }
  const trackedSet = new Set(trackedSkillIds);
  const resolved: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      resolved.push(id);
    }
  };

  const tokens: Array<{ readonly tokenLower: string; readonly isId: boolean; readonly id: string }> =
    [];
  for (const sk of enabledSkills) {
    const nameLower = sk.name.trim().toLowerCase();
    const idLower = sk.id.trim().toLowerCase();
    if (nameLower.length > 0) {
      tokens.push({ tokenLower: nameLower, isId: false, id: sk.id });
    }
    if (idLower.length > 0) {
      tokens.push({ tokenLower: idLower, isId: true, id: sk.id });
    }
  }

  tokens.sort((a, b) => {
    if (b.tokenLower.length !== a.tokenLower.length) {
      return b.tokenLower.length - a.tokenLower.length;
    }
    const aTracked = trackedSet.has(a.id);
    const bTracked = trackedSet.has(b.id);
    if (aTracked !== bTracked) {
      return aTracked ? -1 : 1;
    }
    if (a.isId !== b.isId) {
      return a.isId ? -1 : 1;
    }
    return a.id.localeCompare(b.id);
  });

  for (let i = 0; i < content.length; i += 1) {
    if (content[i] !== '/' || !isSafeSkillStart(content, i)) {
      continue;
    }
    for (const cand of tokens) {
      const endIdx = i + 1 + cand.tokenLower.length;
      if (endIdx > content.length) {
        continue;
      }
      const sliceLower = content.slice(i + 1, endIdx).toLowerCase();
      if (sliceLower === cand.tokenLower && isSafeTokenEnd(content, endIdx, cand.tokenLower, '/')) {
        addId(cand.id);
        i = endIdx - 1;
        break;
      }
    }
  }

  return resolved;
}

function shortModelLabel(rawModel: string | null | undefined): string | null {
  if (!rawModel) {
    return null;
  }
  return rawModel.replace(/^claude-/, '').replace(/^[^/]+\//, '');
}

export function UnifiedComposer({
  channel,
  activeRole,
  rosterAgents,
  members,
  skills,
  driversModels,
  draft,
  hasActiveRun,
  submitting,
  composerError,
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
  const [configurationSaving, setConfigurationSaving] = useState(false);
  const [configurationError, setConfigurationError] = useState<string | null>(null);
  const roleTriggerRef = useRef<HTMLButtonElement | null>(null);
  const roleMenuRef = useRef<HTMLDivElement | null>(null);
  const roleOpenFromKeyboardRef = useRef(false);

  useEffect(() => {
    setRolePopOpen(false);
    setMentionedIds([]);
    setMentionedSkillIds([]);
    setCursorPosition(0);
  }, [channel.id]);

  useEffect(() => {
    if (!rolePopOpen || typeof globalThis.window === 'undefined') {
      return;
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setRolePopOpen(false);
        roleTriggerRef.current?.focus();
      }
    };
    const onPointerDown = (event: globalThis.PointerEvent): void => {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest('.mention-popover, .studio-popover, .capsule-btn, .composer-capsules') ===
        null
      ) {
        setRolePopOpen(false);
      }
    };
    globalThis.window.addEventListener('keydown', onKeyDown, true);
    globalThis.window.addEventListener('pointerdown', onPointerDown);
    return () => {
      globalThis.window.removeEventListener('keydown', onKeyDown, true);
      globalThis.window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [rolePopOpen]);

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
    const roleModel = activeRole !== undefined && activeRole.adapterId === activeAdapterId
      ? activeRole.model
      : null;
    const current = channel.sessionModelOverride ?? roleModel ?? defaultModelForEngine(activeEngineProbe);
    if (current && !models.includes(current)) {
      return [current, ...models];
    }
    return models;
  }, [activeEngineProbe, channel.sessionModelOverride, activeRole?.model, activeRole?.adapterId, activeAdapterId]);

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
    const replacement =
      item.kind === 'everyone'
        ? '@所有人 '
        : item.kind === 'mention'
          ? `@${item.agent.displayName} `
          : `/${item.skill.name} `;
    const nextText =
      draft.slice(0, trigger.startIndex) + replacement + draft.slice(trigger.endIndex);
    const nextCursor = trigger.startIndex + replacement.length;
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
    if (hasActiveRun) {
      await onQueue(payload.content, payload.resolvedMentionIds, payload.resolvedSkillIds);
    } else {
      await onSendMessage(payload.content, payload.resolvedMentionIds, payload.resolvedSkillIds);
    }
    setMentionedIds([]);
    setMentionedSkillIds([]);
    setCursorPosition(0);
  }

  /** 运行中 ⌘Enter：插话（steer 契约）；空闲时退化为发送，不假装能插话。 */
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

  const placeholder =
    channel.type === 'group'
      ? '发送消息（@ 提及成员或 @所有人，Enter 发送）…'
      : hasActiveRun
        ? '运行中：Enter 排队，⌘Enter 插话（Shift+Enter 换行）…'
        : `向 ${activeRole?.displayName ?? '智能体'} 发送指令（Enter 发送，Shift+Enter 换行）…`;

  return (
    <div id="composer-mount" className="composer-wrap">
      <div className="composer-frame">
        {autocompleteItems.length > 0 && trigger !== null ? (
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
                    <span className="text-xs text-muted">通知群内全部成员</span>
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

        {engineUnavailable && activeEngineProbe !== undefined ? (
          <section className="engine-recovery-banner" aria-label="执行引擎恢复" role="alert">
            <CircleAlert size={18} strokeWidth={1.5} className="shrink-0" />
            <div className="engine-recovery-copy">
              <strong>{adapterDisplayName(activeEngineProbe.adapterId)} 当前无法执行任务</strong>
              <span>{engineAvailabilityDetail(activeEngineProbe)}。草稿已保留，不会重复发送。</span>
            </div>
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
            ) : (
              <Button size="sm" onClick={() => onOpenSettings('engines')}>
                检查引擎
              </Button>
            )}
          </section>
        ) : null}

        {rolePopOpen && channel.type !== 'group' ? (
          <div
            ref={roleMenuRef}
            className="mention-popover"
            style={{ left: 'auto', right: 0, width: 'min(400px, 100%)', maxHeight: '360px' }}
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
              const next = event.key === 'Home'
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
                      <div className="muted text-xs">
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

            {activeRole !== undefined ? (
              <>
                <div className="pop-divider" />
                <div className="pop-section-title">
                  本会话模型与推理强度（{adapterDisplayName(activeAdapterId ?? activeRole.adapterId)}）
                </div>
                <div className="stack-sm" style={{ padding: '4px 8px' }}>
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
                      跟随当前引擎默认 ({defaultModelForEngine(activeEngineProbe) ?? activeRole.model ?? '引擎默认'})
                    </option>
                    {availableModels.map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {modelId}
                      </option>
                    ))}
                  </select>

                  <div className="flex-between">
                    <span className="muted text-xs">推理强度</span>
                    <div className="segmented" role="group" aria-label="本会话推理强度覆盖">
                      {supportedEfforts.map((ef) => (
                        <button
                          key={ef}
                          type="button"
                          className="segmented-btn"
                          aria-pressed={effectiveEffort === ef}
                          disabled={configurationSaving}
                          onClick={() => {
                            void updateConfiguration({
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
            {configurationError !== null ? (
              <div className="form-error" role="alert" style={{ margin: '4px 8px' }}>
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
        ) : null}

        <div className="composer-box">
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

          <div className="composer-footer" style={{ justifyContent: 'flex-end' }}>
            <div className="composer-capsules">
              {channel.type !== 'group' && activeRole !== undefined ? (
                <button
                  ref={roleTriggerRef}
                  type="button"
                  className="capsule-btn"
                  aria-haspopup="menu"
                  aria-expanded={rolePopOpen}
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
                    {adapterDisplayName(activeAdapterId ?? activeRole.adapterId)}
                  </span>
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
                  {hasDraftText ? (
                    <Button
                      size="sm"
                      loading={submitting}
                      title="本轮结束后顺序执行"
                      onClick={() => {
                        void handleQueueClick();
                      }}
                    >
                      <ListPlus size={14} strokeWidth={1.5} />
                      <span>排队</span>
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="primary"
                    loading={submitting}
                    title="停止当前运行并清空队列"
                    onClick={() => {
                      void onAbort();
                    }}
                  >
                    <Square size={14} strokeWidth={1.5} />
                    <span>停止</span>
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  loading={submitting}
                  disabled={!hasDraftText || engineUnavailable}
                  title={engineUnavailable ? '当前引擎不可用，请先切换引擎' : undefined}
                  onClick={() => {
                    void handlePrimarySubmit();
                  }}
                >
                  <Send size={14} strokeWidth={1.5} />
                  <span>发送</span>
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
