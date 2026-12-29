import { useState } from 'react';
import type { ComposerSubmitOutcome, PendingComposerImage } from './composer-stop-and-images.js';
import type {
  Channel,
  QueueChannelMessageRequestInput,
  AdapterId,
  ReasoningEffort,
} from '@agent-delegate/contracts';

type TurnOptions = Pick<
  QueueChannelMessageRequestInput,
  'adapterOverride' | 'modelOverride' | 'effortOverride'
>;
export interface Selection {
  readonly role?: string;
  readonly model?: { readonly adapterId: AdapterId; readonly id: string };
  readonly effort?: ReasoningEffort;
}

export const clearModel = {
  sessionAdapterOverride: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
};
export function hasPinnedModel(channel: Channel): boolean {
  return (
    channel.sessionAdapterOverride != null ||
    channel.sessionModelOverride !== null ||
    channel.sessionEffortOverride !== null
  );
}

function turnOptions(choice: Selection): TurnOptions {
  return {
    ...(choice.model
      ? { adapterOverride: choice.model.adapterId, modelOverride: choice.model.id }
      : {}),
    ...(choice.effort ? { effortOverride: choice.effort } : {}),
  };
}

export type SubmitMessage = (
  content: string,
  mentionedAgentIds: readonly string[],
  mentionedSkillIds: readonly string[],
  images?: readonly PendingComposerImage[],
  options?: TurnOptions,
) => Promise<ComposerSubmitOutcome | void>;

export function useComposerSelection(channelId: string, onClose: () => void) {
  const [choices, setChoices] = useState<Record<string, Selection>>({});
  const choice = choices[channelId] ?? {};
  function changeChoice(next: Selection) {
    setChoices((prev) => ({ ...prev, [channelId]: next }));
    onClose();
  }
  function submitWithChoice(fn: SubmitMessage): SubmitMessage {
    return async (content, mentions, skills, images) => {
      const recipients = choice.role
        ? [choice.role, ...mentions.filter((id) => id !== choice.role)]
        : mentions;
      const outcome = await fn(content, recipients, skills, images, turnOptions(choice));
      // A late response must not clear a newer choice or another channel's draft.
      if (outcome?.ok !== false) {
        setChoices((prev) => {
          if (prev[channelId] !== choice) return prev;
          const next = { ...prev };
          delete next[channelId];
          return next;
        });
      }
      return outcome;
    };
  }

  return { choice, changeChoice, submitWithChoice };
}
