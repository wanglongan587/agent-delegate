import { z } from 'zod/v4';
import { NonEmptyStringSchema, NonNegativeSafeIntSchema } from './primitives.js';

export const HIGH_RISK_FUSE_CATEGORIES = [
  'ci_workflow',
  'container_build',
  'dependency_manifest',
  'release_build_script',
  'executable_mode',
  'binary_file',
  'secret_credential_path',
  'external_domain',
  'codeowners_core_path',
] as const;
export const HighRiskFuseCategorySchema = z.enum(HIGH_RISK_FUSE_CATEGORIES);
export type HighRiskFuseCategory = z.infer<typeof HighRiskFuseCategorySchema>;

export const HighRiskDiffHitSchema = z.object({
  category: HighRiskFuseCategorySchema,
  filePath: NonEmptyStringSchema,
  detail: NonEmptyStringSchema,
  matchedPattern: z.string().optional(),
});
export type HighRiskDiffHit = z.infer<typeof HighRiskDiffHitSchema>;

export const HighRiskDiffFuseReportSchema = z.object({
  triggered: z.boolean(),
  fingerprint: NonEmptyStringSchema,
  hits: z.array(HighRiskDiffHitSchema),
  inspectedFilesCount: NonNegativeSafeIntSchema,
});
export type HighRiskDiffFuseReport = z.infer<typeof HighRiskDiffFuseReportSchema>;
export interface HighRiskDiffFileInput {
  readonly path: string;
  readonly oldMode?: string;
  readonly newMode?: string;
  readonly isBinary?: boolean;
  readonly unifiedDiff?: string;
}
export interface EvaluateHighRiskDiffInput {
  readonly diffRevisionKey: string;
  readonly files: readonly HighRiskDiffFileInput[];
  readonly codeownersText?: string | null;
}
