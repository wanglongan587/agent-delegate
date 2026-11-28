import { z } from 'zod/v4';
import { ProcessBackendSchema, ProcessRunStatusSchema } from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  PositiveSafeIntSchema,
  SafeIntSchema,
} from './primitives.js';

/**
 * ProcessRunRecord — supervised OS process execution record mapping 1:1 to all 17 columns of `process_runs`.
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
});
export type ProcessRunRecord = z.infer<typeof ProcessRunRecordSchema>;
