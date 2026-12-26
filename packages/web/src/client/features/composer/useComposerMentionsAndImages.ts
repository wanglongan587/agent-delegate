import {
  type Channel,
  type ChannelMember,
  MAX_MESSAGE_ATTACHMENTS,
  type RosterAgent,
  type Skill,
} from '@agent-delegate/contracts';
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type AutocompleteItem,
  applyAutocompleteReplacement,
  detectAutocompleteTrigger,
  insertMentionToken,
  resolveMentionsFromText,
  resolveSkillsFromText,
} from '../../shared/lib/composer-parser.js';
import { useChatStore } from '../../stores/chat-store.js';
import {
  type ComposerSubmitOutcome,
  extractClipboardImageFiles,
  MAX_ATTACHMENTS_ERROR,
  type PendingComposerImage,
  revokeSafePreviewUrl,
  validateIncomingImageFiles,
} from './composer-stop-and-images.js';

interface UseComposerMentionsAndImagesArgs {
  readonly channel: Channel;
  readonly draft: string;
  readonly rosterAgents: readonly RosterAgent[];
  readonly members: readonly ChannelMember[];
  readonly skills: readonly Skill[];
  readonly pendingRoomMentionDraft: string | null;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly onChangeDraft: (draft: string) => void;
  readonly onClearSteerError: () => void;
  readonly onClosePopovers: () => void;
}

export function useComposerMentionsAndImages({
  channel,
  draft,
  rosterAgents,
  members,
  skills,
  pendingRoomMentionDraft,
  composerRef,
  onChangeDraft,
  onClearSteerError,
  onClosePopovers,
}: UseComposerMentionsAndImagesArgs) {
  const [cursorPosition, setCursorPosition] = useState(0);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
  const [mentionedIds, setMentionedIds] = useState<readonly string[]>([]);
  const [mentionedSkillIds, setMentionedSkillIds] = useState<readonly string[]>([]);
  const [activeAutocompleteIndex, setActiveAutocompleteIndex] = useState(0);
  const [pendingImages, setPendingImages] = useState<readonly PendingComposerImage[]>([]);
  const [imageErrors, setImageErrors] = useState<readonly string[]>([]);
  const [dragOver, setDragOver] = useState(false);

  const pendingImagesRef = useRef<readonly PendingComposerImage[]>([]);
  const dragCounterRef = useRef(0);
  const selectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const userEditSeqRef = useRef(0);
  pendingImagesRef.current = pendingImages;

  useEffect(() => {
    return () => {
      for (const img of pendingImagesRef.current) {
        revokeSafePreviewUrl(img.previewUrl);
      }
    };
  }, []);

  useEffect(() => {
    userEditSeqRef.current += 1;
    setMentionedIds([]);
    setMentionedSkillIds([]);
    setCursorPosition(0);
    setDismissedTriggerKey(null);
    selectionRef.current = { start: 0, end: 0 };
    setImageErrors([]);
    setDragOver(false);
    dragCounterRef.current = 0;
    setPendingImages((prev) => {
      for (const img of prev) revokeSafePreviewUrl(img.previewUrl);
      return prev.length === 0 ? prev : [];
    });
  }, [channel.id]);

  const rosterMap = useMemo(() => {
    const map = new Map<string, RosterAgent>();
    for (const agent of rosterAgents) map.set(agent.id, agent);
    return map;
  }, [rosterAgents]);

  const enabledAgents = useMemo(() => rosterAgents.filter((a) => a.enabled), [rosterAgents]);

  const mentionCandidates: readonly RosterAgent[] = useMemo(() => {
    if (members.length > 0) {
      const resolved = members
        .map((m) => rosterMap.get(m.rosterAgentId))
        .filter((a): a is RosterAgent => a !== undefined && a.enabled);
      if (resolved.length > 0) return resolved;
    }
    return enabledAgents;
  }, [members, rosterMap, enabledAgents]);

  const enabledSkills = useMemo(() => skills.filter((sk) => sk.enabled !== false), [skills]);

  useEffect(() => {
    const trimmed = draft.trim();
    setMentionedIds((prev) => {
      if (prev.length === 0) return prev;
      const present = new Set(
        resolveMentionsFromText(trimmed, mentionCandidates, prev, channel.type === 'group'),
      );
      const next = prev.filter((id) => present.has(id));
      return next.length === prev.length ? prev : next;
    });
    setMentionedSkillIds((prev) => {
      if (prev.length === 0) return prev;
      const present = new Set(resolveSkillsFromText(trimmed, enabledSkills, prev));
      const next = prev.filter((id) => present.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [draft, mentionCandidates, enabledSkills, channel.type]);

  const trigger = detectAutocompleteTrigger(draft, cursorPosition);
  const triggerKey =
    trigger !== null ? `${trigger.kind}:${trigger.startIndex}:${trigger.query}` : null;

  useEffect(() => {
    if (triggerKey === null && dismissedTriggerKey !== null) {
      setDismissedTriggerKey(null);
    }
  }, [triggerKey, dismissedTriggerKey]);

  const autocompleteItems: readonly AutocompleteItem[] = useMemo(() => {
    if (trigger === null) return [];
    const q = trigger.query.toLowerCase();
    if (trigger.kind === 'mention') {
      const agentItems: AutocompleteItem[] = mentionCandidates
        .filter(
          (a) => a.displayName.toLowerCase().includes(q) || a.id.toLowerCase().includes(q),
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

  useEffect(() => {
    setActiveAutocompleteIndex(0);
  }, [trigger?.kind, trigger?.query]);

  function focusAndSelectCursor(nextCursor: number): void {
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

  function syncSelectionFromTextarea(el: HTMLTextAreaElement): void {
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    selectionRef.current = { start, end };
    setCursorPosition(start);
  }

  function applyAutocomplete(item: AutocompleteItem): void {
    if (trigger === null) return;
    userEditSeqRef.current += 1;
    onClearSteerError();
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
    focusAndSelectCursor(nextCursor);
  }

  const insertMentionAtSelection = useCallback(
    (rawToken: string): void => {
      const trimmedToken = rawToken.trim();
      if (trimmedToken.length === 0) return;
      userEditSeqRef.current += 1;
      onClearSteerError();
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
      focusAndSelectCursor(nextCursor);
    },
    [draft, mentionCandidates, mentionedIds, channel.type, onChangeDraft, onClearSteerError],
  );

  const insertMentionAtSelectionRef = useRef(insertMentionAtSelection);
  insertMentionAtSelectionRef.current = insertMentionAtSelection;

  useEffect(() => {
    if (pendingRoomMentionDraft === null) return;
    const token = useChatStore.getState().consumeRoomMentionDraft(channel.id);
    if (token !== null && token.trim().length > 0) {
      insertMentionAtSelectionRef.current(token);
    }
  }, [channel.id, pendingRoomMentionDraft]);

  function insertAutocompleteToken(symbol: '@' | '/'): void {
    userEditSeqRef.current += 1;
    onClearSteerError();
    setDismissedTriggerKey(null);
    onClosePopovers();
    const start = Math.max(0, Math.min(selectionRef.current.start, draft.length));
    const end = Math.max(start, Math.min(selectionRef.current.end, draft.length));
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const inserted = `${before.length > 0 && !/\s$/.test(before) ? ' ' : ''}${symbol}`;
    const nextText = `${before}${inserted}${after}`;
    const nextCursor = before.length + inserted.length;
    onChangeDraft(nextText);
    selectionRef.current = { start: nextCursor, end: nextCursor };
    setCursorPosition(nextCursor);
    focusAndSelectCursor(nextCursor);
  }

  function insertGroupMention(agentId: string): void {
    if (agentId === '__everyone__') {
      insertMentionAtSelection('@所有人');
      return;
    }
    const agent = mentionCandidates.find((a) => a.id === agentId);
    if (!agent) return;
    insertMentionAtSelection(
      agent.displayName.includes(' ') ? `@"${agent.displayName}"` : `@${agent.displayName}`,
    );
  }

  function appendImageFiles(rawFiles: Iterable<File>): void {
    const { accepted, errors } = validateIncomingImageFiles(
      rawFiles,
      pendingImagesRef.current.length,
    );
    if (accepted.length > 0) {
      userEditSeqRef.current += 1;
      onClearSteerError();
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
    onClearSteerError();
    const nextCount = pendingImagesRef.current.filter((img) => img.id !== imageId).length;
    setPendingImages((prev) => {
      const target = prev.find((img) => img.id === imageId);
      if (target !== undefined) revokeSafePreviewUrl(target.previewUrl);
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
    if (event.target.files !== null && event.target.files.length > 0) {
      appendImageFiles(event.target.files);
    }
    event.target.value = '';
  }

  function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    const imageFiles = extractClipboardImageFiles(event);
    if (imageFiles.length === 0) return;
    appendImageFiles(imageFiles);
    const plainText = event.clipboardData?.getData('text/plain');
    if (!plainText || plainText.length === 0) event.preventDefault();
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>): void {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
    event.preventDefault();
    dragCounterRef.current += 1;
    setDragOver(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
    event.preventDefault();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) setDragOver(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    dragCounterRef.current = 0;
    setDragOver(false);
    if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
      appendImageFiles(event.dataTransfer.files);
    }
  }

  function buildFinalPayloadText() {
    const trimmed = draft.trim();
    const images = pendingImagesRef.current;
    if (trimmed.length === 0 && images.length === 0) return null;
    return {
      content: trimmed,
      resolvedMentionIds: resolveMentionsFromText(
        trimmed,
        mentionCandidates,
        mentionedIds,
        channel.type === 'group',
      ),
      resolvedSkillIds: resolveSkillsFromText(trimmed, enabledSkills, mentionedSkillIds),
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
      onClearSteerError();
      setPendingImages((prev) => {
        for (const img of prev) revokeSafePreviewUrl(img.previewUrl);
        return prev.length === 0 ? prev : [];
      });
    }
  }

  const trimmedDraft = draft.trim();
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
  const resolvedMentionPreviewAgent = useMemo(() => {
    if (channel.type !== 'planner' || trimmedDraft.length === 0) return null;
    const ids = resolveMentionsFromText(draft, enabledAgents, mentionedIds, false);
    const firstId = ids[0];
    return firstId ? (enabledAgents.find((a) => a.id === firstId) ?? null) : null;
  }, [channel.type, draft, trimmedDraft.length, enabledAgents, mentionedIds]);

  return {
    enabledAgents,
    mentionCandidates,
    trigger,
    triggerKey,
    autocompleteItems,
    autocompleteOpen,
    activeAutocompleteIndex,
    setActiveAutocompleteIndex,
    setDismissedTriggerKey,
    pendingImages,
    imageErrors,
    dragOver,
    userEditSeqRef,
    hasStructuredRefs:
      resolvedDraftMentionIds.length > 0 || resolvedDraftSkillIds.length > 0,
    resolvedMentionPreviewAgent,
    syncSelectionFromTextarea,
    applyAutocomplete,
    insertAutocompleteToken,
    insertGroupMention,
    handleRemovePendingImage,
    handleImageInputChange,
    handleComposerPaste,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    buildFinalPayloadText,
    applyPostSubmitCleanup,
  };
}
