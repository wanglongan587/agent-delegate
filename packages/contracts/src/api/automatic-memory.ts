import { z } from 'zod/v4';
import { EntityIdSchema, PositiveSafeIntSchema } from '../domain/primitives.js';
import { AdapterIdSchema } from '../domain/enums.js';

const content = z.string().trim().min(1).max(320);
const scope = z.enum(['workspace', 'global']);
const billing = z.enum(['unknown', 'subscription', 'metered']);
const revision = { id: EntityIdSchema, expectedVersion: PositiveSafeIntSchema };
const source = z.object({
  roleId: EntityIdSchema,
  adapterId: AdapterIdSchema,
  model: z.string(),
  connectionId: z.string(),
  available: z.boolean(),
  billing,
  authorized: z.boolean(),
});

export const AutomaticMemoryEntrySchema = z.object({
  id: EntityIdSchema,
  content,
  scope,
  version: PositiveSafeIntSchema,
  deleted: z.boolean(),
  canUndo: z.boolean(),
  source: z.string(),
  updatedAt: z.string(),
  conflict: content.nullable(),
});
export type AutomaticMemoryEntry = z.infer<typeof AutomaticMemoryEntrySchema>;

export const AutomaticMemorySettingsSchema = z.strictObject({
  version: PositiveSafeIntSchema,
  enabled: z.boolean(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().trim().min(1).max(80),
  roleId: EntityIdSchema.nullable(),
  billing,
  allowPaid: z.boolean(),
});
export type AutomaticMemorySettings = z.infer<typeof AutomaticMemorySettingsSchema>;

export const AutomaticMemoryRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('edit'), ...revision, scope, content }),
  z.strictObject({ action: z.enum(['delete', 'undo', 'dismiss']), ...revision }),
  z.strictObject({
    action: z.literal('settings'),
    settings: AutomaticMemorySettingsSchema,
    source: source.optional(),
  }),
  z.strictObject({ action: z.literal('run') }),
  z.strictObject({ action: z.literal('acknowledge'), at: z.string() }),
]);
export type AutomaticMemoryRequest = z.infer<typeof AutomaticMemoryRequestSchema>;

export const AutomaticMemoryResponseSchema = z.object({
  entries: z.array(AutomaticMemoryEntrySchema),
  settings: AutomaticMemorySettingsSchema,
  sources: z.array(source),
  nextRunAt: z.string().nullable(),
  lastRun: z
    .object({
      status: z.enum(['completed', 'skipped', 'failed', 'running', 'uncertain']),
      detail: z.string(),
      at: z.string(),
    })
    .nullable(),
});
export type AutomaticMemoryResponse = z.infer<typeof AutomaticMemoryResponseSchema>;
