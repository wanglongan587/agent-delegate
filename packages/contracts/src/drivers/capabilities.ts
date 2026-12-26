import { z } from 'zod/v4';
import { type AdapterId } from '../domain/enums.js';
import { NonEmptyStringSchema, NonNegativeSafeIntSchema } from '../domain/primitives.js';

export const DriverCapabilitiesSchema = z.object({
  interactiveApproval: z.boolean(),
  mcpStreamableHttp: z.boolean(),
  mcpStdio: z.boolean(),
  persistentProcess: z.boolean(),
});
export type DriverCapabilities = z.infer<typeof DriverCapabilitiesSchema>;

export const DEFAULT_DRIVER_CAPABILITIES: Readonly<
  Record<AdapterId, Readonly<DriverCapabilities>>
> = {
  'claude-code': {
    interactiveApproval: true,
    mcpStreamableHttp: true,
    mcpStdio: true,
    persistentProcess: true,
  },
  codex: {
    interactiveApproval: true,
    mcpStreamableHttp: true,
    mcpStdio: true,
    persistentProcess: true,
  },
  opencode: {
    interactiveApproval: true,
    mcpStreamableHttp: true,
    mcpStdio: true,
    persistentProcess: true,
  },
  pi: {
    interactiveApproval: false,
    mcpStreamableHttp: false,
    mcpStdio: false,
    persistentProcess: false,
  },
  antigravity: {
    interactiveApproval: true,
    mcpStreamableHttp: true,
    mcpStdio: true,
    persistentProcess: true,
  },
} as const;

export const CODEX_EXEC_FALLBACK_CAPABILITIES: Readonly<DriverCapabilities> = {
  interactiveApproval: false,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: false,
} as const;

export const OPENCODE_RUN_FALLBACK_CAPABILITIES: Readonly<DriverCapabilities> = {
  interactiveApproval: false,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: false,
} as const;

export const RawLogPointerSchema = z.object({
  filePath: NonEmptyStringSchema,
  byteOffset: NonNegativeSafeIntSchema,
  byteLength: NonNegativeSafeIntSchema,
  fileIno: z.union([NonNegativeSafeIntSchema, NonEmptyStringSchema]).optional(),
  fileSize: NonNegativeSafeIntSchema.optional(),
  headerByteLength: NonNegativeSafeIntSchema.optional(),
  headerSha256: NonEmptyStringSchema.optional(),
});
export type RawLogPointer = z.infer<typeof RawLogPointerSchema>;
