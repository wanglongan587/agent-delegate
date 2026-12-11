import { z } from 'zod/v4';
import { ChannelSchema, MessageSchema } from '../domain/channels.js';
import { RequirementCardSchema } from '../domain/requirement-card.js';

/**
 * RequirementCard REST DTOs (07 §7「需求卡」· M3 C4-A).
 *
 * - `POST /api/channels/:id/requirement-cards` — empty body; the daemon derives the card from the
 *   room transcript (no client-supplied content, so nothing can be faked from the UI).
 * - `GET  /api/channels/:id/requirement-cards?role=source|target`
 * - `POST /api/requirement-cards/:id/handoff` — creates a clean planner channel carrying only the card.
 */

export const CreateRequirementCardRequestSchema = z.object({}).strict();
export type CreateRequirementCardRequest = z.infer<typeof CreateRequirementCardRequestSchema>;

export const REQUIREMENT_CARD_LIST_ROLES = ['source', 'target'] as const;
export const RequirementCardListRoleSchema = z.enum(REQUIREMENT_CARD_LIST_ROLES);
export type RequirementCardListRole = z.infer<typeof RequirementCardListRoleSchema>;

export const ListRequirementCardsQuerySchema = z.object({
  role: RequirementCardListRoleSchema.default('source'),
});
export type ListRequirementCardsQuery = z.infer<typeof ListRequirementCardsQuerySchema>;
export type ListRequirementCardsQueryInput = z.input<typeof ListRequirementCardsQuerySchema>;

export const RequirementCardResponseSchema = z.object({
  card: RequirementCardSchema,
});
export type RequirementCardResponse = z.infer<typeof RequirementCardResponseSchema>;

export const ListRequirementCardsResponseSchema = z.object({
  cards: z.array(RequirementCardSchema),
});
export type ListRequirementCardsResponse = z.infer<typeof ListRequirementCardsResponseSchema>;

export const HandoffRequirementCardResponseSchema = z.object({
  card: RequirementCardSchema,
  channel: ChannelSchema,
  message: MessageSchema,
});
export type HandoffRequirementCardResponse = z.infer<typeof HandoffRequirementCardResponseSchema>;
