import { type RequirementCard } from '@agent-delegate/shared';
import { type FormEvent, type ReactElement, useEffect, useState } from 'react';
import { useChatStore } from '../../stores/chat-store.js';
import { Badge, Button, Modal } from '../ui/index.js';

export interface HandoffModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly workspaceId: string | null;
  readonly sourceRoomId: string | null;
  readonly initialCard?: RequirementCard | null;
  readonly onHandedOff?: (plannerChannelId: string) => void;
}

export function HandoffModal({
  open,
  onClose,
  workspaceId,
  sourceRoomId,
  initialCard = null,
  onHandedOff,
}: HandoffModalProps): ReactElement | null {
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const requirementCardsByWorkspace = useChatStore((s) => s.requirementCardsByWorkspace);
  const extractingCard = useChatStore((s) => s.extractingCard);

  const extractRequirementCard = useChatStore((s) => s.extractRequirementCard);
  const updateRequirementCard = useChatStore((s) => s.updateRequirementCard);
  const handoffRequirementCard = useChatStore((s) => s.handoffRequirementCard);
  const selectChannel = useChatStore((s) => s.selectChannel);

  const workspaceChannels = workspaceId !== null ? (channelsByWorkspace[workspaceId] ?? []) : [];
  const plannerChannels = workspaceChannels.filter((c) => c.type === 'planner');
  const workspaceCards =
    workspaceId !== null ? (requirementCardsByWorkspace[workspaceId] ?? []) : [];
  const roomCards =
    sourceRoomId !== null
      ? workspaceCards.filter((c) => c.sourceGroupRoomId === sourceRoomId)
      : workspaceCards;

  const [activeCard, setActiveCard] = useState<RequirementCard | null>(initialCard);
  const [extractTitle, setExtractTitle] = useState('');
  const [title, setTitle] = useState('');
  const [backgroundGoal, setBackgroundGoal] = useState('');
  const [decisionsText, setDecisionsText] = useState('');
  const [excludedText, setExcludedText] = useState('');
  const [pathsText, setPathsText] = useState('');
  const [targetPlannerChannelId, setTargetPlannerChannelId] = useState<string>('');
  const [startPlannerTurn, setStartPlannerTurn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function populateFromCard(card: RequirementCard | null): void {
    setActiveCard(card);
    if (card === null) {
      setTitle('');
      setBackgroundGoal('');
      setDecisionsText('');
      setExcludedText('');
      setPathsText('');
      return;
    }
    setTitle(card.title);
    setBackgroundGoal(card.backgroundGoal);
    setDecisionsText(card.agreedDecisions.join('\n'));
    setExcludedText(card.excludedScope.join('\n'));
    setPathsText(card.relatedCodePaths.join('\n'));
    setTargetPlannerChannelId(card.targetPlannerChannelId ?? plannerChannels[0]?.id ?? '');
  }

  useEffect(() => {
    if (!open) {
      return;
    }
    const candidate = initialCard ?? roomCards[roomCards.length - 1] ?? null;
    populateFromCard(candidate);
    setTargetPlannerChannelId(
      candidate?.targetPlannerChannelId ?? plannerChannels[0]?.id ?? '',
    );
    setExtractTitle('');
    setStartPlannerTurn(true);
    setError(null);
    setBusy(false);
  }, [open, initialCard]);

  async function handleExtract(): Promise<void> {
    if (sourceRoomId === null) {
      setError('Source Group Room is required to extract a Requirement Card.');
      return;
    }
    setError(null);
    try {
      const card = await extractRequirementCard(sourceRoomId, {
        ...(extractTitle.trim().length > 0 ? { title: extractTitle.trim() } : {}),
      });
      populateFromCard(card);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to extract requirement card.');
    }
  }

  function splitLines(raw: string): string[] {
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  async function handleHandoffSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (activeCard === null) {
      setError('Extract or select a Requirement Card first.');
      return;
    }
    if (title.trim().length === 0 || backgroundGoal.trim().length === 0) {
      setError('Title and background goal are required.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const updated = await updateRequirementCard(activeCard.id, {
        title: title.trim(),
        backgroundGoal: backgroundGoal.trim(),
        agreedDecisions: splitLines(decisionsText),
        excludedScope: splitLines(excludedText),
        relatedCodePaths: splitLines(pathsText),
        status: 'confirmed',
      });
      const res = await handoffRequirementCard(updated.id, {
        ...(targetPlannerChannelId.length > 0 ? { targetPlannerChannelId } : {}),
        startPlannerTurn,
      });
      await selectChannel(res.plannerChannel.id);
      onHandedOff?.(res.plannerChannel.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to handoff requirement card.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Requirement Card & Planner Handoff"
      subtitle="Distill group consensus into a clean structured brief before handing off to a Planner Channel."
      maxWidth={720}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy || extractingCard}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="handoff-modal-form"
            variant="primary"
            loading={busy}
            disabled={activeCard === null || extractingCard}
          >
            Confirm &amp; Handoff to Planner
          </Button>
        </>
      }
    >
      {error !== null ? (
        <div role="alert" className="form-error">
          {error}
        </div>
      ) : null}

      {sourceRoomId !== null ? (
        <div
          style={{
            padding: 10,
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-elevated)',
            display: 'grid',
            gridTemplateColumns: '1fr auto',
            gap: 8,
            alignItems: 'center',
          }}
        >
          <input
            className="input"
            placeholder="Optional card title override for extraction..."
            value={extractTitle}
            onChange={(e) => setExtractTitle(e.target.value)}
          />
          <Button
            variant="primary"
            size="sm"
            loading={extractingCard}
            onClick={() => {
              void handleExtract();
            }}
          >
            Extract from Room
          </Button>
        </div>
      ) : null}

      {roomCards.length > 1 ? (
        <div className="form-field">
          <label htmlFor="handoff-card-select" className="form-label">
            Select Requirement Card
          </label>
          <select
            id="handoff-card-select"
            className="select"
            value={activeCard?.id ?? ''}
            onChange={(e) => {
              const found = roomCards.find((c) => c.id === e.target.value) ?? null;
              populateFromCard(found);
            }}
          >
            {roomCards.map((card) => (
              <option key={card.id} value={card.id}>
                {card.title} ({card.status})
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {activeCard === null ? (
        <div className="form-hint">
          No Requirement Card yet. Click "Extract from Room" to distill the discussion.
        </div>
      ) : (
        <form
          id="handoff-modal-form"
          onSubmit={(e) => {
            void handleHandoffSubmit(e);
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Badge variant="info">Card ID: {activeCard.id}</Badge>
            <Badge variant={activeCard.status === 'handed_off' ? 'success' : 'default'}>
              {activeCard.status}
            </Badge>
          </div>

          <div className="form-field">
            <label htmlFor="card-title-input" className="form-label">
              Title
            </label>
            <input
              id="card-title-input"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
            />
          </div>

          <div className="form-field">
            <label htmlFor="card-goal-input" className="form-label">
              Background &amp; Goal
            </label>
            <textarea
              id="card-goal-input"
              className="textarea"
              value={backgroundGoal}
              onChange={(e) => setBackgroundGoal(e.target.value)}
              required
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="form-field">
              <label htmlFor="card-decisions-input" className="form-label">
                Agreed Decisions (one per line)
              </label>
              <textarea
                id="card-decisions-input"
                className="textarea"
                value={decisionsText}
                onChange={(e) => setDecisionsText(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label htmlFor="card-excluded-input" className="form-label">
                Excluded Scope (one per line)
              </label>
              <textarea
                id="card-excluded-input"
                className="textarea"
                value={excludedText}
                onChange={(e) => setExcludedText(e.target.value)}
              />
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="card-paths-input" className="form-label">
              Related Code Paths (repo-relative POSIX paths, one per line)
            </label>
            <textarea
              id="card-paths-input"
              className="textarea mono"
              value={pathsText}
              onChange={(e) => setPathsText(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label htmlFor="handoff-target-planner-select" className="form-label">
              Target Planner Channel
            </label>
            <select
              id="handoff-target-planner-select"
              className="select"
              value={targetPlannerChannelId}
              onChange={(e) => setTargetPlannerChannelId(e.target.value)}
            >
              {plannerChannels.length === 0 ? (
                <option value="">Auto-create new Planner Channel</option>
              ) : (
                <>
                  {plannerChannels.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      # {ch.title}
                    </option>
                  ))}
                  <option value="">Auto-create new Planner Channel</option>
                </>
              )}
            </select>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={startPlannerTurn}
              onChange={(e) => setStartPlannerTurn(e.target.checked)}
            />
            <span>Immediately wake Planner to propose Execution Plan</span>
          </label>
        </form>
      )}
    </Modal>
  );
}
