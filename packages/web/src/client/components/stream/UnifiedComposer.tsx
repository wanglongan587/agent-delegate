import {
  ALLOWED_IMAGE_MIME_TYPES,
  type AdapterId,
  type AllowedImageMimeType,
  type Channel,
  type ChannelMember,
  type DriversModelsResponse,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type ReasoningEffort,
  type RosterAgent,
  type Skill,
  type UpdateChannelRequest,
} from '@agent-delegate/shared';
import {
  ArrowRight,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  CircleAlert,
  CornerDownLeft,
  GitBranch,
  ImagePlus,
  ListOrdered,
  ListPlus,
  Loader2,
  SlidersHorizontal,
  Sparkles,
  Square,
  Users,
  X,
} from 'lucide-react';
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type AutocompleteItem,
  applyAutocompleteReplacement,
  defaultEffortsForAdapter,
  detectAutocompleteTrigger,
  insertMentionToken,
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
import { getVocab } from '../../lib/vocab.js';
import { makeScopedDiffKey, useAppStore } from '../../stores/app-store.js';
import { type ChannelQueueKnowledge, useChatStore } from '../../stores/chat-store.js';
import type { QueuedMessageItem, SettingsSection } from '../../stores/types.js';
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

export interface PendingComposerImage {
  readonly id: string;
  readonly file: File;
  readonly name: string;
  readonly mimeType: AllowedImageMimeType;
  readonly sizeBytes: number;
  readonly previewUrl: string;
}

const ALLOWED_IMAGE_MIME_SET: ReadonlySet<string> = new Set(ALLOWED_IMAGE_MIME_TYPES);
const IMAGE_FILE_ACCEPT = ALLOWED_IMAGE_MIME_TYPES.join(',');
const EMPTY_QUEUED_ITEMS: readonly QueuedMessageItem[] = [];
const MAX_ATTACHMENTS_ERROR = `单条消息最多附加 ${MAX_MESSAGE_ATTACHMENTS} 张图片。`;
const useIsomorphicLayoutEffect =
  typeof globalThis.window !== 'undefined' ? useLayoutEffect : useEffect;

function effortDisplayLabel(effort: ReasoningEffort | null | undefined): string {
  switch (effort) {
    case 'low':
      return '低';
    case 'medium':
      return '中';
    case 'high':
      return '高';
    case 'xhigh':
      return '极高';
    default:
      return '';
  }
}

interface StopProgressSnapshot {
  readonly toolCallCount: number;
  readonly inspectedFiles: readonly string[];
  readonly editedFiles: readonly string[];
  readonly hasTextOutput: boolean;
}

interface PostStopFeedback {
  readonly queueSummary: string;
  readonly progressSummary: string;
}

function collectChannelStopProgress(channelId: string, workspaceId: string): StopProgressSnapshot {
  const chatState = useChatStore.getState();
  const appState = useAppStore.getState();
  let toolCallCount = 0;
  let hasTextOutput = false;
  const inspectedSet = new Set<string>();
  const editedSet = new Set<string>();

  for (const stream of Object.values(chatState.liveStreamsByRunId)) {
    if (
      stream.channelId !== channelId ||
      (stream.status !== 'running' && stream.status !== 'completed_pending_persist')
    ) {
      continue;
    }
    toolCallCount += stream.toolCalls.length;
    if (stream.text.trim().length > 0) {
      hasTextOutput = true;
    }
    for (const f of stream.inspectedFiles) {
      inspectedSet.add(f);
    }
    for (const f of stream.editedFiles ?? []) {
      editedSet.add(f);
    }
  }

  const scopedKey = makeScopedDiffKey(workspaceId, 'working_tree', channelId);
  const scopedDiff = appState.scopedDiffsByKey[scopedKey] ?? appState.scopedDiffStatsByKey[scopedKey];
  if (scopedDiff !== undefined) {
    for (const f of scopedDiff.files) {
      if (f.filePath) {
        editedSet.add(f.filePath);
      }
    }
  }

  return {
    toolCallCount,
    inspectedFiles: Array.from(inspectedSet),
    editedFiles: Array.from(editedSet),
    hasTextOutput,
  };
}

function formatStopProgressCopy(snapshot: StopProgressSnapshot, mode: 'confirm' | 'post'): string {
  if (snapshot.editedFiles.length > 0) {
    const sample = snapshot.editedFiles.slice(0, 3).join('、');
    const suffix = snapshot.editedFiles.length > 3 ? ` 等 ${snapshot.editedFiles.length} 个文件` : '';
    return mode === 'confirm'
      ? `已观察到 ${snapshot.editedFiles.length} 个文件改动（${sample}${suffix}）；停止不会自动回滚已写入的改动。`
      : `已观察到 ${snapshot.editedFiles.length} 个文件改动（${sample}${suffix}）。`;
  }
  if (snapshot.toolCallCount > 0 || snapshot.hasTextOutput) {
    const inspectedPart =
      snapshot.inspectedFiles.length > 0 ? `，查阅 ${snapshot.inspectedFiles.length} 个文件` : '';
    return mode === 'confirm'
      ? `当前回合已执行 ${snapshot.toolCallCount} 次工具调用${inspectedPart}；本地文件改动尚未完成采集，停止后请在右侧「变更」面板核对。`
      : `已执行 ${snapshot.toolCallCount} 次工具调用${inspectedPart}；完整文件改动尚未采集，请在右侧「变更」面板核对真实改动。`;
  }
  return mode === 'confirm'
    ? '当前回合尚未采集到文件改动记录（未采集不代表无磁盘改动，停止后请以右侧「变更」面板为准）。'
    : '尚未采集到文件变更记录（不代表未修改磁盘文件，请以右侧「变更」面板为准）。';
}

function inferImageMimeType(file: File): AllowedImageMimeType | null {
  const rawType = file.type.toLowerCase().trim();
  if (rawType === 'image/jpg') {
    return 'image/jpeg';
  }
  if (ALLOWED_IMAGE_MIME_SET.has(rawType)) {
    return rawType as AllowedImageMimeType;
  }
  const lowerName = file.name.toLowerCase();
  if (lowerName.endsWith('.png')) {
    return 'image/png';
  }
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (lowerName.endsWith('.webp')) {
    return 'image/webp';
  }
  if (lowerName.endsWith('.gif')) {
    return 'image/gif';
  }
  return null;
}

function createSafePreviewUrl(file: File): string {
  try {
    if (typeof globalThis.URL?.createObjectURL === 'function') {
      return globalThis.URL.createObjectURL(file);
    }
  } catch {
    // Non-browser / test DOM without createObjectURL
  }
  return '';
}

function revokeSafePreviewUrl(url: string): void {
  if (!url.startsWith('blob:')) {
    return;
  }
  try {
    if (typeof globalThis.URL?.revokeObjectURL === 'function') {
      globalThis.URL.revokeObjectURL(url);
    }
  } catch {
    // Best-effort cleanup
  }
}

export interface UnifiedComposerProps {
  readonly channel: Channel;
  readonly branchLabel?: string;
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
    images?: readonly PendingComposerImage[],
  ) => Promise<ComposerSubmitOutcome | void>;
  readonly onQueue: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
    images?: readonly PendingComposerImage[],
  ) => Promise<ComposerSubmitOutcome | void>;
  /** 运行中 Mod+Enter 插话（steer）；空闲时 Mod+Enter 等同发送。 */
  readonly onSteer: (prompt: string) => Promise<ComposerSubmitOutcome | void>;
  readonly onAbort: () => Promise<boolean | void | { clearedQueueCount: number }>;
}

export function UnifiedComposer({
  channel,
  branchLabel,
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
  const workspace = useAppStore(
    (s) => s.workspaces.find((w) => w.id === channel.workspaceId) ?? null,
  );
  const vocab = useMemo(() => getVocab(workspace), [workspace]);
  const resolvedBranchLabel = branchLabel ?? (workspace !== null ? vocab.branchBadgeLabel : 'main');
  const queuedItems = useChatStore(
    (s) => s.queuedItemsByChannel[channel.id] ?? EMPTY_QUEUED_ITEMS,
  );
  const pendingRoomMentionDraft = useChatStore(
    (s) => s.roomMentionDraftByChannelId[channel.id] ?? null,
  );

  const [cursorPosition, setCursorPosition] = useState(0);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
  const [mentionedIds, setMentionedIds] = useState<readonly string[]>([]);
  const [mentionedSkillIds, setMentionedSkillIds] = useState<readonly string[]>([]);
  const [activeAutocompleteIndex, setActiveAutocompleteIndex] = useState(0);
  const [rolePopOpen, setRolePopOpen] = useState(false);
  const [runActionsOpen, setRunActionsOpen] = useState(false);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [stopAttemptedInModal, setStopAttemptedInModal] = useState(false);
  const [postStopFeedback, setPostStopFeedback] = useState<PostStopFeedback | null>(null);
  const [configurationSaving, setConfigurationSaving] = useState(false);
  const [configurationError, setConfigurationError] = useState<string | null>(null);
  const [pendingImages, setPendingImages] = useState<readonly PendingComposerImage[]>([]);
  const [imageErrors, setImageErrors] = useState<readonly string[]>([]);
  const [steerGuidanceError, setSteerGuidanceError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [overlayPlacement, setOverlayPlacement] = useState<{
    readonly side: 'top' | 'bottom';
    readonly offsetX: number;
    readonly maxHeight: number;
  }>({ side: 'top', offsetX: 0, maxHeight: 320 });
  const frameRef = useRef<HTMLDivElement | null>(null);
  const roleTriggerRef = useRef<HTMLButtonElement | null>(null);
  const roleMenuRef = useRef<HTMLDivElement | null>(null);
  const autocompleteRef = useRef<HTMLDivElement | null>(null);
  const roleOpenFromKeyboardRef = useRef(false);
  const autocompleteOpenRef = useRef(false);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const pendingImagesRef = useRef<readonly PendingComposerImage[]>([]);
  const dragCounterRef = useRef(0);
  const selectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const mountedRef = useRef(true);
  const channelIdRef = useRef(channel.id);
  const userEditSeqRef = useRef(0);
  const imageInputId = useId();
  const autocompleteListboxId = useId();

  pendingImagesRef.current = pendingImages;
  channelIdRef.current = channel.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const img of pendingImagesRef.current) {
        revokeSafePreviewUrl(img.previewUrl);
      }
    };
  }, []);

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
    userEditSeqRef.current += 1;
    setRolePopOpen(false);
    setRunActionsOpen(false);
    setOverflowMenuOpen(false);
    setStopConfirmOpen(false);
    setStopAttemptedInModal(false);
    setPostStopFeedback(null);
    setMentionedIds([]);
    setMentionedSkillIds([]);
    setCursorPosition(0);
    setDismissedTriggerKey(null);
    selectionRef.current = { start: 0, end: 0 };
    setImageErrors([]);
    setSteerGuidanceError(null);
    setDragOver(false);
    dragCounterRef.current = 0;
    setPendingImages((prev) => {
      for (const img of prev) {
        revokeSafePreviewUrl(img.previewUrl);
      }
      return prev.length === 0 ? prev : [];
    });
  }, [channel.id]);

  useEffect(() => {
    if (!hasActiveRun) {
      setRunActionsOpen(false);
      setStopConfirmOpen(false);
      setStopAttemptedInModal(false);
      setSteerGuidanceError(null);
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
  const triggerKey = trigger !== null ? `${trigger.kind}:${trigger.startIndex}:${trigger.query}` : null;

  useEffect(() => {
    if (triggerKey === null && dismissedTriggerKey !== null) {
      setDismissedTriggerKey(null);
    }
  }, [triggerKey, dismissedTriggerKey]);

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

  const autocompleteOpen =
    trigger !== null && triggerKey !== dismissedTriggerKey && autocompleteItems.length > 0;

  autocompleteOpenRef.current = autocompleteOpen;

  useEffect(() => {
    if (autocompleteOpen) {
      setRolePopOpen(false);
      setRunActionsOpen(false);
      setOverflowMenuOpen(false);
    }
  }, [autocompleteOpen]);

  useEffect(() => {
    if (stopConfirmOpen) {
      setRolePopOpen(false);
      setRunActionsOpen(false);
      setOverflowMenuOpen(false);
      if (triggerKey !== null) {
        setDismissedTriggerKey(triggerKey);
      }
    }
  }, [stopConfirmOpen, triggerKey]);

  useEffect(() => {
    setActiveAutocompleteIndex(0);
  }, [trigger?.kind, trigger?.query]);

  const setRoleMenuOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)): void => {
      setRolePopOpen((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        if (resolved) {
          setRunActionsOpen(false);
          setOverflowMenuOpen(false);
          if (triggerKey !== null) {
            setDismissedTriggerKey(triggerKey);
          }
        }
        return resolved;
      });
    },
    [triggerKey],
  );

  const handleRunActionsOpenChange = useCallback(
    (nextOpen: boolean): void => {
      if (nextOpen) {
        setRolePopOpen(false);
        setOverflowMenuOpen(false);
        if (triggerKey !== null) {
          setDismissedTriggerKey(triggerKey);
        }
      }
      setRunActionsOpen(nextOpen);
    },
    [triggerKey],
  );

  const handleOverflowOpenChange = useCallback(
    (nextOpen: boolean): void => {
      if (nextOpen) {
        setRolePopOpen(false);
        setRunActionsOpen(false);
        if (triggerKey !== null) {
          setDismissedTriggerKey(triggerKey);
        }
      }
      setOverflowMenuOpen(nextOpen);
    },
    [triggerKey],
  );

  const activeInlineOverlayOpen = autocompleteOpen || (rolePopOpen && channel.type !== 'group');

  const updateInlineOverlayPlacement = useCallback((): void => {
    if (!activeInlineOverlayOpen || typeof globalThis.window === 'undefined') {
      return;
    }
    const anchorEl = frameRef.current;
    const menuEl = autocompleteOpen ? autocompleteRef.current : roleMenuRef.current;
    if (anchorEl === null || menuEl === null) {
      return;
    }
    const anchorRect = anchorEl.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    if (
      anchorRect.width === 0 &&
      anchorRect.height === 0 &&
      anchorRect.top === 0 &&
      anchorRect.bottom === 0
    ) {
      return;
    }
    const vw = globalThis.window.innerWidth || 1440;
    const vh = globalThis.window.innerHeight || 900;
    const margin = 8;
    const gap = 6;
    const defaultCap = rolePopOpen ? 360 : 220;
    const spaceAbove = Math.max(0, anchorRect.top - gap - margin);
    const spaceBelow = Math.max(0, vh - margin - (anchorRect.bottom + gap));
    const naturalHeight = Math.max(menuEl.scrollHeight, menuRect.height, rolePopOpen ? 240 : 160);
    const side: 'top' | 'bottom' =
      naturalHeight > spaceAbove && spaceBelow > spaceAbove ? 'bottom' : 'top';
    const availableHeight = side === 'top' ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(120, Math.min(defaultCap, Math.floor(availableHeight)));

    const measuredWidth = menuRect.width > 0 ? menuRect.width : rolePopOpen ? 400 : 360;
    const effectiveWidth = Math.min(measuredWidth, Math.max(160, vw - margin * 2));
    let offsetX = 0;
    if (anchorRect.left + effectiveWidth > vw - margin) {
      offsetX = Math.round(
        Math.max(margin - anchorRect.left, vw - margin - (anchorRect.left + effectiveWidth)),
      );
    } else if (anchorRect.left < margin) {
      offsetX = Math.round(margin - anchorRect.left);
    }

    setOverlayPlacement((prev) =>
      prev.side === side && prev.offsetX === offsetX && prev.maxHeight === maxHeight
        ? prev
        : { side, offsetX, maxHeight },
    );
  }, [activeInlineOverlayOpen, autocompleteOpen, rolePopOpen]);

  useIsomorphicLayoutEffect(() => {
    if (!activeInlineOverlayOpen || typeof globalThis.window === 'undefined') {
      return;
    }
    updateInlineOverlayPlacement();
    const win = globalThis.window;
    win.addEventListener('resize', updateInlineOverlayPlacement);
    win.addEventListener('scroll', updateInlineOverlayPlacement, true);
    return () => {
      win.removeEventListener('resize', updateInlineOverlayPlacement);
      win.removeEventListener('scroll', updateInlineOverlayPlacement, true);
    };
  }, [activeInlineOverlayOpen, updateInlineOverlayPlacement, autocompleteItems.length]);

  const activeAdapterId = channel.sessionAdapterOverride ?? activeRole?.adapterId ?? null;
  const activeEngineProbe = useMemo(() => {
    if (activeAdapterId === null || !driversModels) {
      return undefined;
    }
    return driversModels.engines.find((e) => e.adapterId === activeAdapterId);
  }, [activeAdapterId, driversModels]);
  const activeAvailability =
    activeEngineProbe !== undefined ? getEngineAvailability(activeEngineProbe) : null;
  const allEnginesUnavailable =
    activeAdapterId === null &&
    driversModels !== null &&
    driversModels.engines.length > 0 &&
    driversModels.engines.every((e) => !getEngineAvailability(e).usable);
  const engineUnavailable =
    (activeAvailability !== null && !activeAvailability.usable) || allEnginesUnavailable;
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

  function syncSelectionFromTextarea(el: HTMLTextAreaElement): void {
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    selectionRef.current = { start, end };
    setCursorPosition(start);
  }

  function applyAutocomplete(item: AutocompleteItem): void {
    if (trigger === null) {
      return;
    }
    userEditSeqRef.current += 1;
    setSteerGuidanceError(null);
    setDismissedTriggerKey(null);
    const { nextText, nextCursor } = applyAutocompleteReplacement(draft, trigger, item);
    onChangeDraft(nextText);
    selectionRef.current = { start: nextCursor, end: nextCursor };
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

  const insertMentionAtSelection = useCallback(
    (rawToken: string): void => {
      const trimmedToken = rawToken.trim();
      if (trimmedToken.length === 0) {
        return;
      }
      userEditSeqRef.current += 1;
      setSteerGuidanceError(null);
      setDismissedTriggerKey(null);
      const { nextText, nextCursor } = insertMentionToken(
        draft,
        selectionRef.current.start,
        selectionRef.current.end,
        trimmedToken,
      );
      onChangeDraft(nextText);
      selectionRef.current = { start: nextCursor, end: nextCursor };
      setCursorPosition(nextCursor);
      const nextResolved = resolveMentionsFromText(
        nextText.trim(),
        mentionCandidates,
        mentionedIds,
        channel.type === 'group',
      );
      if (nextResolved.length > 0) {
        setMentionedIds((prev) => Array.from(new Set([...prev, ...nextResolved])));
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
    },
    [draft, mentionCandidates, mentionedIds, channel.type, onChangeDraft, composerRef],
  );

  const insertMentionAtSelectionRef = useRef(insertMentionAtSelection);
  insertMentionAtSelectionRef.current = insertMentionAtSelection;

  useEffect(() => {
    if (pendingRoomMentionDraft === null) {
      return;
    }
    const token = useChatStore.getState().consumeRoomMentionDraft(channel.id);
    if (token === null || token.trim().length === 0) {
      return;
    }
    insertMentionAtSelectionRef.current(token);
  }, [channel.id, pendingRoomMentionDraft]);

  function insertAutocompleteToken(symbol: '@' | '/'): void {
    userEditSeqRef.current += 1;
    setSteerGuidanceError(null);
    setDismissedTriggerKey(null);
    setRolePopOpen(false);
    setRunActionsOpen(false);
    setOverflowMenuOpen(false);

    const start = Math.max(0, Math.min(selectionRef.current.start, draft.length));
    const end = Math.max(start, Math.min(selectionRef.current.end, draft.length));
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const leadSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    const inserted = `${leadSpace}${symbol}`;
    const nextText = `${before}${inserted}${after}`;
    const nextCursor = before.length + inserted.length;

    onChangeDraft(nextText);
    selectionRef.current = { start: nextCursor, end: nextCursor };
    setCursorPosition(nextCursor);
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
      insertMentionAtSelection('@所有人');
      return;
    }
    const agent = mentionCandidates.find((a) => a.id === agentId);
    if (agent === undefined) {
      return;
    }
    const token = agent.displayName.includes(' ')
      ? `@"${agent.displayName}"`
      : `@${agent.displayName}`;
    insertMentionAtSelection(token);
  }

  function appendImageFiles(rawFiles: Iterable<File>): void {
    const incoming = Array.from(rawFiles);
    if (incoming.length === 0) {
      return;
    }
    const errors: string[] = [];
    const accepted: PendingComposerImage[] = [];
    const currentCount = pendingImagesRef.current.length;
    let remainingSlots = MAX_MESSAGE_ATTACHMENTS - currentCount;
    let recordedLimitError = false;

    for (const file of incoming) {
      const mimeType = inferImageMimeType(file);
      if (mimeType === null) {
        errors.push(`「${file.name || '未命名文件'}」格式不支持，仅支持 PNG、JPEG、WebP、GIF 图片。`);
        continue;
      }
      if (file.size <= 0) {
        errors.push(`「${file.name || '未命名图片'}」内容为空。`);
        continue;
      }
      if (file.size > MAX_IMAGE_ATTACHMENT_BYTES) {
        errors.push(
          `「${file.name || '图片'}」超过 ${Math.round(MAX_IMAGE_ATTACHMENT_BYTES / (1024 * 1024))} MB 限制。`,
        );
        continue;
      }
      if (remainingSlots <= 0) {
        if (!recordedLimitError) {
          errors.push(MAX_ATTACHMENTS_ERROR);
          recordedLimitError = true;
        }
        continue;
      }
      remainingSlots -= 1;
      const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1] ?? 'png';
      const fallbackName = `image-${Date.now()}-${accepted.length + 1}.${ext}`;
      accepted.push({
        id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        file,
        name: file.name && file.name.trim().length > 0 ? file.name.trim() : fallbackName,
        mimeType,
        sizeBytes: file.size,
        previewUrl: createSafePreviewUrl(file),
      });
    }

    if (accepted.length > 0) {
      userEditSeqRef.current += 1;
      setSteerGuidanceError(null);
      setPendingImages((prev) => [...prev, ...accepted]);
    }
    if (errors.length > 0) {
      setImageErrors((prev) => Array.from(new Set([...prev, ...errors])));
    } else if (accepted.length > 0) {
      setImageErrors([]);
    }
  }

  function handleRemovePendingImage(imageId: string): void {
    userEditSeqRef.current += 1;
    setSteerGuidanceError(null);
    const nextCount = pendingImagesRef.current.filter((img) => img.id !== imageId).length;
    setPendingImages((prev) => {
      const target = prev.find((img) => img.id === imageId);
      if (target !== undefined) {
        revokeSafePreviewUrl(target.previewUrl);
      }
      return prev.filter((img) => img.id !== imageId);
    });
    if (nextCount < MAX_MESSAGE_ATTACHMENTS) {
      setImageErrors((prev) => {
        const filtered = prev.filter((msg) => msg !== MAX_ATTACHMENTS_ERROR);
        return filtered.length === prev.length ? prev : filtered;
      });
    }
  }

  function handleImageInputChange(event: ChangeEvent<HTMLInputElement>): void {
    const files = event.target.files;
    if (files !== null && files.length > 0) {
      appendImageFiles(files);
    }
    event.target.value = '';
  }

  function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    const clipboard = event.clipboardData;
    if (!clipboard) {
      return;
    }
    const imageFiles: File[] = [];
    if (clipboard.items && clipboard.items.length > 0) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file !== null) {
            imageFiles.push(file);
          }
        }
      }
    } else if (clipboard.files && clipboard.files.length > 0) {
      for (const file of Array.from(clipboard.files)) {
        if (inferImageMimeType(file) !== null) {
          imageFiles.push(file);
        }
      }
    }
    if (imageFiles.length === 0) {
      return;
    }
    appendImageFiles(imageFiles);
    const plainText = clipboard.getData('text/plain');
    if (!plainText || plainText.length === 0) {
      event.preventDefault();
    }
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>): void {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) {
      return;
    }
    event.preventDefault();
    dragCounterRef.current += 1;
    setDragOver(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) {
      return;
    }
    event.preventDefault();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setDragOver(false);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    dragCounterRef.current = 0;
    setDragOver(false);
    const files = event.dataTransfer?.files;
    if (files !== undefined && files.length > 0) {
      appendImageFiles(files);
    }
  }

  function openImagePicker(): void {
    imageInputRef.current?.click();
  }

  function buildFinalPayloadText(): {
    readonly content: string;
    readonly resolvedMentionIds: readonly string[];
    readonly resolvedSkillIds: readonly string[];
    readonly images: readonly PendingComposerImage[];
  } | null {
    const trimmed = draft.trim();
    const images = pendingImagesRef.current;
    if (trimmed.length === 0 && images.length === 0) {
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
      images,
    };
  }

  function applyPostSubmitCleanup(outcome: ComposerSubmitOutcome | void): void {
    if (outcome === undefined || (outcome.ok && outcome.shouldClearReferences !== false)) {
      setMentionedIds([]);
      setMentionedSkillIds([]);
      setCursorPosition(0);
      setDismissedTriggerKey(null);
      selectionRef.current = { start: 0, end: 0 };
      setImageErrors([]);
      setSteerGuidanceError(null);
      setPendingImages((prev) => {
        for (const img of prev) {
          revokeSafePreviewUrl(img.previewUrl);
        }
        return prev.length === 0 ? prev : [];
      });
    }
  }

  const trimmedDraft = draft.trim();
  const hasDraftText = trimmedDraft.length > 0;
  const hasPendingImages = pendingImages.length > 0;
  const hasSubmittableInput = hasDraftText || hasPendingImages;
  const resolvedDraftMentionIds = useMemo(
    () =>
      resolveMentionsFromText(
        trimmedDraft,
        mentionCandidates,
        mentionedIds,
        channel.type === 'group',
      ),
    [trimmedDraft, mentionCandidates, mentionedIds, channel.type],
  );
  const resolvedDraftSkillIds = useMemo(
    () => resolveSkillsFromText(trimmedDraft, enabledSkills, mentionedSkillIds),
    [trimmedDraft, enabledSkills, mentionedSkillIds],
  );
  const hasStructuredRefs =
    resolvedDraftMentionIds.length > 0 || resolvedDraftSkillIds.length > 0;

  const primaryBlockedReason = engineUnavailable
    ? '当前引擎不可用，请先切换引擎'
    : submitting
      ? '正在提交上一条操作'
      : !hasSubmittableInput
        ? '请输入指令内容或添加图片'
        : null;
  const steerBlockedReason = engineUnavailable
    ? '当前引擎不可用，请先切换引擎'
    : submitting
      ? '正在提交上一条操作'
      : hasPendingImages
        ? '插话仅支持纯文本，当前包含图片附件；请按 Enter 或使用「排队」发送。'
        : hasStructuredRefs
          ? '插话仅支持纯文本，当前包含 @成员 或 /技能 引用；请按 Enter 或使用「排队」发送。'
          : !hasDraftText
            ? '请先输入插话内容'
            : null;
  const canSubmitRunAction = primaryBlockedReason === null;
  const canSteerRunAction = hasActiveRun && steerBlockedReason === null;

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
    if (primaryBlockedReason !== null) {
      return;
    }
    const payload = buildFinalPayloadText();
    if (payload === null) {
      return;
    }
    setSteerGuidanceError(null);
    setPostStopFeedback(null);
    const submitChannelId = channel.id;
    const submitEditSeq = userEditSeqRef.current;
    try {
      const outcome = hasActiveRun
        ? await onQueue(
            payload.content,
            payload.resolvedMentionIds,
            payload.resolvedSkillIds,
            payload.images.length > 0 ? payload.images : undefined,
          )
        : await onSendMessage(
            payload.content,
            payload.resolvedMentionIds,
            payload.resolvedSkillIds,
            payload.images.length > 0 ? payload.images : undefined,
          );
      if (
        mountedRef.current &&
        channelIdRef.current === submitChannelId &&
        userEditSeqRef.current === submitEditSeq
      ) {
        applyPostSubmitCleanup(outcome);
      }
    } catch {
      // Preserve draft, previews & references on failure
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
    if (steerBlockedReason !== null) {
      if (hasPendingImages || hasStructuredRefs) {
        setSteerGuidanceError(steerBlockedReason);
      }
      setRunActionsOpen(false);
      return;
    }
    const payload = buildFinalPayloadText();
    if (payload === null || payload.images.length > 0 || payload.resolvedMentionIds.length > 0 || payload.resolvedSkillIds.length > 0) {
      return;
    }
    setSteerGuidanceError(null);
    setPostStopFeedback(null);
    setRunActionsOpen(false);
    const submitChannelId = channel.id;
    const submitEditSeq = userEditSeqRef.current;
    try {
      const outcome = await onSteer(payload.content);
      if (
        mountedRef.current &&
        channelIdRef.current === submitChannelId &&
        userEditSeqRef.current === submitEditSeq
      ) {
        applyPostSubmitCleanup(outcome);
      }
    } catch {
      // Preserve draft & references on failure
    }
  }

  async function handleQueueClick(): Promise<void> {
    if (primaryBlockedReason !== null) {
      return;
    }
    const payload = buildFinalPayloadText();
    if (payload === null) {
      return;
    }
    setSteerGuidanceError(null);
    setPostStopFeedback(null);
    setRunActionsOpen(false);
    const submitChannelId = channel.id;
    const submitEditSeq = userEditSeqRef.current;
    try {
      const outcome = await onQueue(
        payload.content,
        payload.resolvedMentionIds,
        payload.resolvedSkillIds,
        payload.images.length > 0 ? payload.images : undefined,
      );
      if (
        mountedRef.current &&
        channelIdRef.current === submitChannelId &&
        userEditSeqRef.current === submitEditSeq
      ) {
        applyPostSubmitCleanup(outcome);
      }
    } catch {
      // Preserve draft, previews & references on failure
    }
  }

  function finalizeStopFeedback(
    stopChannelId: string,
    stopWorkspaceId: string,
    queueBeforeStop: ChannelQueueKnowledge,
    preStopProgress: StopProgressSnapshot,
    clearedQueueCount?: number,
  ): void {
    if (!mountedRef.current || channelIdRef.current !== stopChannelId) {
      return;
    }
    const postProgress = collectChannelStopProgress(stopChannelId, stopWorkspaceId);
    const mergedEdited = Array.from(
      new Set([...preStopProgress.editedFiles, ...postProgress.editedFiles]),
    );
    const mergedInspected = Array.from(
      new Set([...preStopProgress.inspectedFiles, ...postProgress.inspectedFiles]),
    );
    const mergedSnapshot: StopProgressSnapshot = {
      toolCallCount: Math.max(preStopProgress.toolCallCount, postProgress.toolCallCount),
      inspectedFiles: mergedInspected,
      editedFiles: mergedEdited,
      hasTextOutput: preStopProgress.hasTextOutput || postProgress.hasTextOutput,
    };
    const queueSummary =
      clearedQueueCount !== undefined
        ? clearedQueueCount > 0 ? `已清空 ${clearedQueueCount} 条待发消息` : '当前无待发排队消息'
        : queueBeforeStop.kind === 'known_count'
          ? `已请求清空 ${queueBeforeStop.count} 条待发消息`
          : queueBeforeStop.kind === 'unknown'
            ? '待发队列已按服务端状态一并中止清空'
            : '当前无待发排队消息';
    setPostStopFeedback({
      queueSummary,
      progressSummary: formatStopProgressCopy(mergedSnapshot, 'post'),
    });
  }

  async function executeStopAbort(): Promise<boolean> {
    const stopChannelId = channel.id;
    const stopWorkspaceId = channel.workspaceId;
    const queueBeforeStop = resolvedQueueKnowledge;
    const preStopProgress = collectChannelStopProgress(stopChannelId, stopWorkspaceId);
    try {
      const result = await onAbort();
      if (result === false) {
        return false;
      }
      finalizeStopFeedback(
        stopChannelId, stopWorkspaceId, queueBeforeStop, preStopProgress,
        typeof result === 'object' ? result.clearedQueueCount : undefined,
      );
      return true;
    } catch {
      return false;
    }
  }

  function handleStopButtonClick(): void {
    if (aborting) {
      return;
    }
    setRolePopOpen(false);
    setRunActionsOpen(false);
    setOverflowMenuOpen(false);
    if (resolvedQueueKnowledge.kind !== 'known_zero') {
      setStopAttemptedInModal(false);
      setStopConfirmOpen(true);
      return;
    }
    void executeStopAbort();
  }

  async function handleConfirmStop(): Promise<void> {
    if (aborting) {
      return;
    }
    setStopAttemptedInModal(true);
    const ok = await executeStopAbort();
    if (ok && mountedRef.current) {
      setStopConfirmOpen(false);
      setStopAttemptedInModal(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key === 'Process') {
      return;
    }
    const hasMod = event.ctrlKey || event.metaKey;
    const hasPlainEnterModifiers = !hasMod && !event.shiftKey && !event.altKey;
    const hasModEnterOnly = hasMod && !event.shiftKey && !event.altKey;

    if (autocompleteOpen) {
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
      if (
        (event.key === 'Enter' && hasPlainEnterModifiers) ||
        (event.key === 'Tab' && !hasMod && !event.altKey)
      ) {
        event.preventDefault();
        event.stopPropagation();
        const picked = autocompleteItems[activeAutocompleteIndex];
        if (picked !== undefined) {
          applyAutocomplete(picked);
        }
        return;
      }
      if (event.key === 'Enter' && (hasMod || event.altKey)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (triggerKey !== null) {
          setDismissedTriggerKey(triggerKey);
        }
        return;
      }
    }

    if (event.key === 'Enter' && hasModEnterOnly) {
      event.preventDefault();
      void handleSteerSubmit();
      return;
    }

    if (event.key === 'Enter' && hasPlainEnterModifiers) {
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
  const modEnterLabel = formatModShortcut('Enter');
  const contextKindPrefix =
    channel.isolationMode === 'worktree'
      ? '工作树'
      : vocab.isVirtual
        ? '自由空间'
        : vocab.isFolder
          ? '本地目录'
          : '工作区';
  const effortText = effortDisplayLabel(effectiveEffort);
  const boundaryChipLabel =
    channel.type === 'group'
      ? vocab.isVirtual
        ? '纯讨论 · 无文件工具'
        : '群聊只读 · 禁改文件'
      : vocab.isVirtual
        ? '纯对话 · 无本地目录'
        : vocab.isFolder
          ? '本地目录 · 变更可对比'
          : channel.isolationMode === 'worktree'
            ? '工作树隔离'
            : '当前工作区';
  const summaryEngineLabel =
    activeAdapterId !== null
      ? adapterDisplayName(activeAdapterId)
      : activeRole !== undefined
        ? adapterDisplayName(activeRole.adapterId)
        : '未绑定引擎';

  const placeholder =
    channel.type === 'group'
      ? hasActiveRun
        ? `运行中：Enter 排队，${modEnterLabel} 插话…`
        : '补充观点，或提出新的问题…'
      : hasActiveRun
        ? `运行中：Enter 排队，${modEnterLabel} 插话…`
        : '描述任务，或继续追问…';

  const activeOptionId =
    autocompleteOpen && activeAutocompleteIndex >= 0 && activeAutocompleteIndex < autocompleteItems.length
      ? `${autocompleteListboxId}-opt-${activeAutocompleteIndex}`
      : undefined;

  const inlineOverlayStyle = {
    maxHeight: `${overlayPlacement.maxHeight}px`,
    ...(overlayPlacement.offsetX !== 0
      ? { transform: `translateX(${overlayPlacement.offsetX}px)` }
      : {}),
  };

  const autocompleteOverlay =
    autocompleteOpen && trigger !== null ? (
      <div
        ref={autocompleteRef}
        id={autocompleteListboxId}
        className="mention-popover"
        role="listbox"
        aria-label={trigger.kind === 'mention' ? '提及成员' : '插入技能'}
        data-side={overlayPlacement.side}
        style={inlineOverlayStyle}
      >
        {autocompleteItems.map((item, index) => {
          const isActive = index === activeAutocompleteIndex;
          const optionId = `${autocompleteListboxId}-opt-${index}`;
          if (item.kind === 'everyone') {
            return (
              <button
                key="__everyone__"
                id={optionId}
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
                id={optionId}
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
              id={optionId}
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
    rolePopOpen && channel.type !== 'group' && !autocompleteOpen ? (
      <div
        ref={roleMenuRef}
        className="mention-popover composer-role-menu"
        role="menu"
        aria-label="选择智能体与本会话模型"
        data-side={overlayPlacement.side}
        style={inlineOverlayStyle}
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
        <div
          className="composer-context-summary"
          data-composer-readonly="true"
          aria-label="当前会话上下文详情"
        >
          <div className="composer-context-summary__row">
            <span className="composer-context-summary__label">当前分支</span>
            <span
              className={`composer-context-summary__value${vocab.headInfo.isError ? ' text-danger' : ''}`}
              title={vocab.headInfo.detail}
            >
              {workspace !== null ? `${workspace.name} · ` : ''}
              {contextKindPrefix} · {resolvedBranchLabel}
            </span>
          </div>
          {workspace !== null &&
          workspace.kind === 'git' &&
          workspace.defaultBranch &&
          workspace.currentBranch &&
          workspace.defaultBranch !== workspace.currentBranch ? (
            <div className="composer-context-summary__row">
              <span className="composer-context-summary__label">默认分支</span>
              <span className="composer-context-summary__value">{workspace.defaultBranch}</span>
            </div>
          ) : null}
          <div className="composer-context-summary__row">
            <span className="composer-context-summary__label">边界</span>
            <span className="composer-context-summary__value">{boundaryChipLabel}</span>
          </div>
          <div className="composer-context-summary__row">
            <span className="composer-context-summary__label">引擎</span>
            <span className="composer-context-summary__value">
              {summaryEngineLabel}
              {shortModel ? ` · ${shortModel}` : ''}
              {effortText ? ` · ${effortText}` : ''}
            </span>
          </div>
        </div>
        <div className="pop-divider" />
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
        {enabledAgents.length === 0 ? (
          <div className="composer-role-menu__empty muted">
            当前没有已启用的智能体，请先在设置中启用或创建角色。
          </div>
        ) : (
          enabledAgents.map((agent) => {
            const selected = activeRole?.id === agent.id;
            const agentEngine = driversModels?.engines.find((e) => e.adapterId === agent.adapterId);
            const agentAvailability =
              agentEngine !== undefined ? getEngineAvailability(agentEngine) : null;
            const agentUnavailable = agentAvailability !== null && !agentAvailability.usable;
            return (
              <button
                key={agent.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={`pop-item${selected ? ' is-selected' : ''}${agentUnavailable ? ' is-unavailable' : ''}`}
                disabled={configurationSaving}
                title={
                  agentUnavailable && agentEngine !== undefined
                    ? `默认引擎不可用：${engineAvailabilityDetail(agentEngine)}`
                    : undefined
                }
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
                    <div>
                      {agent.displayName}
                      {agentUnavailable ? (
                        <span className="chip chip--del" style={{ marginLeft: 6 }}>
                          引擎不可用
                        </span>
                      ) : null}
                    </div>
                    <div className="muted mono">
                      {adapterDisplayName(agent.adapterId)}
                      {agent.model ? ` · ${agent.model}` : ''}
                    </div>
                  </span>
                </span>
                {selected ? <Check size={14} strokeWidth={1.5} /> : null}
              </button>
            );
          })
        )}

        {activeAdapterId !== null || activeRole !== undefined ? (
          <>
            <div className="pop-divider" />
            <div className="pop-section-title">
              本会话模型与推理强度（
              {activeAdapterId !== null
                ? adapterDisplayName(activeAdapterId)
                : activeRole !== undefined
                  ? adapterDisplayName(activeRole.adapterId)
                  : '默认引擎'}
              ）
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
                  {defaultModelForEngine(activeEngineProbe) ?? activeRole?.model ?? '引擎默认'})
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
                      aria-label={`推理强度 ${effortDisplayLabel(ef)}`}
                      title={`推理强度：${effortDisplayLabel(ef)}`}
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
          <span>前往角色工坊</span>
          <ArrowRight size={14} strokeWidth={1.5} />
        </button>
        <div className="composer-role-menu__persist muted" data-testid="composer-config-persist-note">
          以上配置仅对当前会话生效并自动保存
        </div>
      </div>
    ) : null;

  const bannerNode =
    composerError !== null ||
    imageErrors.length > 0 ||
    steerGuidanceError !== null ||
    composerNotice !== null ||
    postStopFeedback !== null ||
    (engineUnavailable && (activeEngineProbe !== undefined || allEnginesUnavailable)) ? (
      <div className="composer-banner-stack">
        {composerError !== null ? (
          <div role="alert" className="form-error">
            {composerError}
          </div>
        ) : null}

        {imageErrors.length > 0 ? (
          <div role="alert" className="form-error composer-image-errors">
            {imageErrors.map((errMsg) => (
              <div key={errMsg}>{errMsg}</div>
            ))}
          </div>
        ) : null}

        {steerGuidanceError !== null ? (
          <div role="alert" className="form-error">
            {steerGuidanceError}
          </div>
        ) : null}

        {composerNotice !== null ? (
          <div role="status" className="composer-notice-bar">
            {composerNotice}
          </div>
        ) : null}

        {postStopFeedback !== null ? (
          <div role="status" className="composer-notice-bar composer-stop-feedback">
            <div className="composer-stop-feedback__copy">
              <strong>已停止当前运行 · {postStopFeedback.queueSummary}</strong>
              <span>{postStopFeedback.progressSummary}</span>
            </div>
            <Button
              size="sm"
              variant="ghost"
              aria-label="关闭停止回执"
              onClick={() => setPostStopFeedback(null)}
            >
              知道了
            </Button>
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
        ) : engineUnavailable && allEnginesUnavailable ? (
          <section className="engine-recovery-banner" aria-label="执行引擎恢复" role="alert">
            <CircleAlert size={18} strokeWidth={1.5} className="shrink-0" />
            <div className="engine-recovery-copy">
              <strong>当前没有可用的执行引擎</strong>
              <span>所有本地 CLI 引擎均未就绪。草稿已保留，请检查引擎安装与登录状态。</span>
            </div>
            <div className="row-xs shrink-0">
              <Button
                id="btn-composer-open-engines"
                size="sm"
                variant="default"
                onClick={() => onOpenSettings('engines')}
              >
                检查引擎
              </Button>
            </div>
          </section>
        ) : null}
      </div>
    ) : null;

  const footerActions: ComposerActionItem[] = [];
  const overflowActions: ComposerActionItem[] = [];

  // Auto-resize textarea height to match Prototype resizeComposer()
  useEffect(() => {
    const el = composerRef.current;
    if (el === null) {
      return;
    }
    el.style.height = 'auto';
    if (el.scrollHeight > 0) {
      el.style.height = `${Math.min(el.scrollHeight, 170)}px`;
    }
  }, [draft, channel.id, composerRef]);

  // Slot 1: 角色与模型 (single/planner channel) — always accessible even when activeRole is absent
  if (channel.type !== 'group') {
    const roleLabel =
      activeRole?.displayName ??
      (activeAdapterId !== null ? adapterDisplayName(activeAdapterId) : '选择智能体');
    const engineLabel = summaryEngineLabel;
    const fullRoleTitle = `${contextKindPrefix} · ${resolvedBranchLabel} · ${roleLabel} · ${engineLabel}${shortModel ? ` · ${shortModel}` : ''}${effortText ? ` · 推理强度:${effortText}` : ''}`;
    footerActions.push({
      id: 'role-model',
      label: roleLabel,
      priority: 'high',
      renderInline: () => (
        <button
          ref={roleTriggerRef}
          type="button"
          className="capsule-btn composer-context-trigger composer-role-trigger"
          aria-haspopup="menu"
          aria-expanded={rolePopOpen}
          title={fullRoleTitle}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              roleOpenFromKeyboardRef.current = true;
              setRoleMenuOpen(true);
            }
          }}
          onClick={(event) => {
            roleOpenFromKeyboardRef.current = event.detail === 0;
            setRoleMenuOpen((p) => !p);
          }}
        >
          <GitBranch size={14} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
          <span className="composer-context-branch">{resolvedBranchLabel}</span>
          <span className="composer-context-dot" aria-hidden="true">
            ·
          </span>
          <span className="capsule-role-label">{roleLabel}</span>
          {shortModel ? (
            <span className="capsule-model-label">· {shortModel}</span>
          ) : null}
          <ChevronDown size={13} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
        </button>
      ),
    });
  } else if (mentionCandidates.length > 0) {
    const groupMentionOptions = [
      { value: '__pick__', label: '圆桌成员', disabled: true },
      { value: '__everyone__', label: '@所有人', meta: '通知全部成员' },
      ...mentionCandidates.map((a) => ({
        value: a.id,
        label: `@${a.displayName}`,
        meta: adapterDisplayName(a.adapterId),
      })),
    ];
    footerActions.push({
      id: 'group-mention',
      label: '圆桌成员',
      priority: 'high',
      renderInline: () => (
        <div
          className="composer-pill-wrap"
          title={`${workspace !== null ? `${workspace.name} · ` : ''}${resolvedBranchLabel} · ${boundaryChipLabel}`}
          onMouseDown={() => {
            setRolePopOpen(false);
            setRunActionsOpen(false);
            setOverflowMenuOpen(false);
            if (triggerKey !== null) {
              setDismissedTriggerKey(triggerKey);
            }
          }}
        >
          <PillSelect
            ariaLabel="群聊点名"
            value="__pick__"
            prefixIcon={<Users size={13} strokeWidth={1.6} />}
            options={groupMentionOptions}
            onChange={(picked) => {
              if (picked !== '__pick__') {
                insertGroupMention(picked);
              }
            }}
          />
        </div>
      ),
    });
  }

  // Slot: 添加图片（空闲时常驻，运行中收入溢出菜单以保持 4 目标预算内零警告）
  const attachImageAction: ComposerActionItem = {
    id: 'attach-image',
    label: pendingImages.length > 0 ? `添加图片 (${pendingImages.length})` : '添加图片',
    priority: hasActiveRun ? 'overflow' : 'normal',
    icon: <ImagePlus size={14} strokeWidth={1.5} />,
    disabled: submitting || pendingImages.length >= MAX_MESSAGE_ATTACHMENTS,
    title:
      pendingImages.length >= MAX_MESSAGE_ATTACHMENTS
        ? `单条消息最多附加 ${MAX_MESSAGE_ATTACHMENTS} 张图片`
        : '添加图片（支持选择文件、粘贴或拖拽）',
    ariaLabel: '添加图片',
    onSelect: openImagePicker,
    renderInline: () => (
      <button
        type="button"
        id="btn-composer-attach-image"
        className={`btn btn--sm btn--ghost composer-attach-btn${pendingImages.length > 0 ? ' has-attachments' : ''}`}
        disabled={submitting || pendingImages.length >= MAX_MESSAGE_ATTACHMENTS}
        aria-label={
          pendingImages.length > 0
            ? `添加图片（已选 ${pendingImages.length} 张）`
            : '添加图片'
        }
        title={
          pendingImages.length >= MAX_MESSAGE_ATTACHMENTS
            ? `单条消息最多附加 ${MAX_MESSAGE_ATTACHMENTS} 张图片`
            : '添加图片（支持选择文件、粘贴或拖拽）'
        }
        onClick={openImagePicker}
      >
        <ImagePlus size={15} strokeWidth={1.6} />
        {pendingImages.length > 0 ? <span className="mono">{pendingImages.length}</span> : null}
      </button>
    ),
  };

  if (hasActiveRun) {
    overflowActions.push(attachImageAction);
  } else {
    footerActions.push(attachImageAction);
  }

  // Show read-only workspace/branch/boundary summary inside "更多" popover for group rooms
  if (channel.type === 'group') {
    overflowActions.push({
      id: 'group-context-info',
      label: '会话上下文',
      priority: 'overflow',
      renderOverflow: () => (
        <div
          className="composer-context-summary composer-context-summary--overflow"
          data-composer-readonly="true"
          aria-label="当前圆桌上下文详情"
        >
          {workspace !== null ? (
            <div className="composer-context-summary__row">
              <span className="composer-context-summary__label">工作区</span>
              <span className="composer-context-summary__value">{workspace.name}</span>
            </div>
          ) : null}
          <div className="composer-context-summary__row">
            <span className="composer-context-summary__label">环境</span>
            <span className="composer-context-summary__value">{resolvedBranchLabel}</span>
          </div>
          <div className="composer-context-summary__row">
            <span className="composer-context-summary__label">边界</span>
            <span className="composer-context-summary__value">{boundaryChipLabel}</span>
          </div>
        </div>
      ),
    });
  }

  // Always keep / skill and @ mention triggers reachable without exceeding the 4-action budget
  overflowActions.push(
    {
      id: 'trigger-skill',
      label: '插入技能',
      meta: '/',
      icon: <Sparkles size={14} strokeWidth={1.5} />,
      disabled: submitting,
      title: '插入技能命令 (/)',
      ariaLabel: '插入技能命令',
      onSelect: () => insertAutocompleteToken('/'),
    },
    {
      id: 'trigger-mention',
      label: '提及成员',
      meta: '@',
      icon: <AtSign size={14} strokeWidth={1.5} />,
      disabled: submitting,
      title: '提及智能体成员 (@)',
      ariaLabel: '提及成员',
      onSelect: () => insertAutocompleteToken('@'),
    },
  );

  // Slot 2 (when running): 运行操作 Popover -> mouse-accessible 排队 & 插话 without shifting CTA
  if (hasActiveRun) {
    footerActions.push({
      id: 'run-actions',
      label: '运行操作',
      priority: 'high',
      renderInline: () => (
        <Popover
          open={runActionsOpen}
          onOpenChange={handleRunActionsOpenChange}
          side="top"
          align="end"
          className="composer-run-popover"
          trigger={
            <button
              type="button"
              id="btn-composer-run-actions"
              className="btn btn--sm btn--ghost composer-run-actions-btn"
              aria-haspopup="menu"
              aria-expanded={runActionsOpen}
              title={`排队（Enter）或插话（${modEnterLabel}）`}
              onClick={() => handleRunActionsOpenChange(!runActionsOpen)}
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
              title={canSubmitRunAction ? '本轮结束后顺序执行 (Enter)' : (primaryBlockedReason ?? '请输入指令内容或添加图片')}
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
              disabled={!canSteerRunAction}
              title={
                canSteerRunAction
                  ? `立即向当前回合插话 (${modEnterLabel})`
                  : (steerBlockedReason ?? '请先输入插话内容')
              }
              onClick={() => {
                void handleSteerSubmit();
              }}
            >
              <span className="composer-run-menu__item">
                <CornerDownLeft size={14} strokeWidth={1.5} />
                <span>
                  <span className="composer-run-menu__label">插话</span>
                  <span className="composer-run-menu__meta muted">
                    {hasPendingImages || hasStructuredRefs ? '纯文本可用，当前请用排队' : '立即插入当前回合'}
                  </span>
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
  const stopButtonTitle = aborting
    ? '正在停止当前运行…'
    : resolvedQueueKnowledge.kind === 'known_count'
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
  const stopConfirmProgressCopy = stopConfirmOpen
    ? formatStopProgressCopy(collectChannelStopProgress(channel.id, channel.workspaceId), 'confirm')
    : '';

  const primaryCta = hasActiveRun ? (
    <Button
      size="sm"
      variant="secondary"
      className="composer-primary-cta composer-stop-cta"
      loading={aborting}
      title={stopButtonTitle}
      aria-label="停止"
      onClick={handleStopButtonClick}
    >
      {aborting ? (
        <Loader2 size={15} strokeWidth={2} className="composer-cta-spinner" aria-hidden="true" />
      ) : (
        <Square size={14} strokeWidth={1.8} aria-hidden="true" />
      )}
      <span className="sr-only">停止</span>
    </Button>
  ) : (
    <Button
      size="sm"
      variant="primary"
      className="composer-primary-cta"
      loading={submitting}
      disabled={!hasSubmittableInput || engineUnavailable}
      aria-label="发送"
      title={
        submitting
          ? '正在发送…'
          : engineUnavailable
            ? '当前引擎不可用，请先切换引擎'
            : !hasSubmittableInput
              ? '请输入指令内容或添加图片'
              : '发送消息 (Enter)'
      }
      onClick={() => {
        void handlePrimarySubmit();
      }}
    >
      {submitting ? (
        <Loader2 size={15} strokeWidth={2} className="composer-cta-spinner" aria-hidden="true" />
      ) : (
        <ArrowUp size={16} strokeWidth={2} aria-hidden="true" />
      )}
      <span className="sr-only">发送</span>
    </Button>
  );

  const composerHintNode = (
    <span className="composer-key-hint">
      {aborting
        ? '正在停止当前运行…'
        : submitting
          ? '正在发送…'
          : hasActiveRun
            ? `Enter 排队 · ${modEnterLabel} 插话`
            : 'Enter 发送'}
    </span>
  );

  const latestQueuedPreview = queuedItems[queuedItems.length - 1]?.preview;
  const hasKnownPendingUnknown =
    resolvedQueueKnowledge.kind === 'unknown' &&
    ((resolvedQueueKnowledge.minCount ?? 0) > 0 || queuedItems.length > 0);
  const queueStripText =
    resolvedQueueKnowledge.kind === 'known_count'
      ? `已排队指令 (${resolvedQueueKnowledge.count})${latestQueuedPreview ? `：${latestQueuedPreview}` : ''}`
      : resolvedQueueKnowledge.kind === 'unknown' && resolvedQueueKnowledge.reason === 'pending_queue'
        ? `正在同步排队指令${resolvedQueueKnowledge.minCount ? `（已确认 ${resolvedQueueKnowledge.minCount} 条）` : ''}…`
        : resolvedQueueKnowledge.kind === 'unknown' && resolvedQueueKnowledge.reason === 'reconnected'
          ? `连接已恢复，正在同步待发队列状态${resolvedQueueKnowledge.minCount ? `（断线前 ${resolvedQueueKnowledge.minCount} 条）` : ''}…`
          : hasKnownPendingUnknown
            ? `待发队列状态未确认（本地可见 ${resolvedQueueKnowledge.minCount ?? queuedItems.length} 条），停止前将确认`
            : null;

  return (
    <div id="composer-mount" className="composer-wrap">
      <div
        ref={frameRef}
        className={`composer-frame${dragOver ? ' is-drag-over' : ''}`}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {queueStripText !== null ? (
          <div className="rfc-strip queue-strip" role="status" aria-label="排队消息状态">
            <span className="flex-row text-xs">
              <ListOrdered size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>{queueStripText}</span>
            </span>
          </div>
        ) : null}
        <input
          ref={imageInputRef}
          id={imageInputId}
          type="file"
          accept={IMAGE_FILE_ACCEPT}
          multiple
          className="visually-hidden"
          aria-label="选择要发送的图片文件"
          tabIndex={-1}
          onChange={handleImageInputChange}
        />
        <ComposerShell
          banner={bannerNode}
          autocomplete={autocompleteOverlay ?? roleMenuOverlay ?? undefined}
          actions={footerActions}
          overflowActions={overflowActions}
          overflowOpen={overflowMenuOpen}
          onOverflowOpenChange={handleOverflowOpenChange}
          readonlyMeta={composerHintNode}
          primaryAction={primaryCta}
          maxPersistentActions={4}
          streaming={hasActiveRun}
          className="composer-shell-main"
        >
          <div
            className="composer-context-chips visually-hidden"
            data-composer-readonly="true"
            aria-label="当前会话上下文"
          >
            {workspace !== null ? (
              <span className="composer-context-chip" title={`工作空间：${workspace.name}`}>
                {workspace.name}
              </span>
            ) : null}
            {channel.type === 'group' ? (
              <span className="composer-context-chip" title={`环境：${resolvedBranchLabel}`}>
                {resolvedBranchLabel}
              </span>
            ) : null}
            <span className="composer-context-chip composer-context-chip--boundary">
              {boundaryChipLabel}
            </span>
          </div>
          {pendingImages.length > 0 ? (
            <div className="composer-attachments" role="list" aria-label="待发送的图片">
              {pendingImages.map((img) => (
                <div key={img.id} className="composer-attachment-item" role="listitem">
                  {img.previewUrl ? (
                    <img
                      className="composer-attachment-thumb"
                      src={img.previewUrl}
                      alt={img.name}
                      title={img.name}
                    />
                  ) : (
                    <span className="composer-attachment-fallback" title={img.name}>
                      {img.name}
                    </span>
                  )}
                  <button
                    type="button"
                    className="composer-attachment-remove"
                    aria-label={`移除图片 ${img.name}`}
                    title={`移除 ${img.name}`}
                    disabled={submitting}
                    onClick={() => handleRemovePendingImage(img.id)}
                  >
                    <X size={12} strokeWidth={2} />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          <textarea
            id="composer-input"
            ref={composerRef}
            role="combobox"
            aria-label="消息输入框"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={autocompleteOpen}
            aria-controls={autocompleteOpen ? autocompleteListboxId : undefined}
            aria-activedescendant={activeOptionId}
            aria-multiline="true"
            className="composer-textarea"
            rows={1}
            placeholder={placeholder}
            value={draft}
            onChange={(e) => {
              userEditSeqRef.current += 1;
              setSteerGuidanceError(null);
              onChangeDraft(e.target.value);
              syncSelectionFromTextarea(e.currentTarget);
            }}
            onClick={(e) => {
              syncSelectionFromTextarea(e.currentTarget);
            }}
            onKeyUp={(e) => {
              if (!e.nativeEvent.isComposing && e.keyCode !== 229) {
                syncSelectionFromTextarea(e.currentTarget);
              }
            }}
            onSelect={(e) => {
              syncSelectionFromTextarea(e.currentTarget);
            }}
            onPaste={handleComposerPaste}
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
              {aborting ? '正在停止…' : stopConfirmActionLabel}
            </Button>
          </>
        }
      >
        <p className="composer-stop-confirm-copy">{stopConfirmCopy}</p>
        <p className="composer-stop-progress">{stopConfirmProgressCopy}</p>
        {stopAttemptedInModal && composerError !== null ? (
          <div role="alert" className="form-error">
            {composerError}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
