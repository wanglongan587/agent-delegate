import { z } from 'zod/v4';
import { ProcessBackendSchema, ProcessRunStatusSchema } from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  PositiveSafeIntSchema,
  SafeIntSchema,
} from './primitives.js';
import { ContextDeliveryReceiptSchema } from './receipts.js';

/**
 * ProcessRunRecord — supervised OS process execution record mapping to `process_runs` (with optional v4 contextReceipt).
 */
export const ProcessRunRecordSchema = z.object({
  id: EntityIdSchema,
  backend: ProcessBackendSchema,
  status: ProcessRunStatusSchema,
  pid: PositiveSafeIntSchema.nullable(),
  pgid: PositiveSafeIntSchema.nullable(),
  bootId: NonEmptyStringSchema.nullable(),
  processStartTicks: z.string().regex(/^\d+$/).nullable(),
  systemdUnit: NonEmptyStringSchema.nullable(),
  command: z
    .array(z.string())
    .min(1, 'command must contain at least the executable argv[0].')
    .refine((cmd) => (cmd[0]?.trim().length ?? 0) > 0, {
      message: 'command[0] (executable) must not be empty or whitespace-only.',
    }),
  cwd: NonEmptyStringSchema,
  logPath: NonEmptyStringSchema,
  stderrPath: NonEmptyStringSchema,
  stopRequested: z.boolean().default(false),
  exitCode: SafeIntSchema.nullable(),
  signal: NonEmptyStringSchema.nullable(),
  startedAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema.nullable(),
  contextReceipt: ContextDeliveryReceiptSchema.nullable().optional(),
});
export type ProcessRunRecord = z.infer<typeof ProcessRunRecordSchema>;
