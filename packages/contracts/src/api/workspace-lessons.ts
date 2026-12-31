import { z } from 'zod/v4';
import * as P from '../domain/primitives.js';

export const WorkspaceLessonStatusSchema = z.enum([
  'observed',
  'promotion_ready',
  'hardened',
  'dismissed',
]);
export type WorkspaceLessonStatus = z.infer<typeof WorkspaceLessonStatusSchema>;

export const LessonSignalSourceSchema = z.enum([
  'diff_revert_mark',
  'plan_hunk_rejected',
  'turn_rollback',
  'maker_blocker',
  'subtask_failure',
]);
export type LessonSignalSource = z.infer<typeof LessonSignalSourceSchema>;

export const CalendarDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const { EntityIdSchema: Id, IsoTimestampSchema: Ts, NonEmptyStringSchema: Str } = P;
const { NonNegativeSafeIntSchema: Int0, SafeSkillNameSchema: Skill } = P;
const TsNull = Ts.nullable().default(null);

export const LessonSampleSchema = z.object({
  source: LessonSignalSourceSchema,
  day: CalendarDaySchema,
  refId: Str,
  filePath: Str.nullable().default(null),
  summary: Str,
  observedAt: Ts,
});
export type LessonSample = z.infer<typeof LessonSampleSchema>;

export const WorkspaceLessonSchema = z.object({
  id: Id,
  workspaceId: Id,
  patternKey: Str,
  title: Str,
  category: Str,
  ruleSummary: Str,
  rootCause: z.string().default(''),
  suggestedCheckScript: Str,
  howToFix: Str,
  distinctDays: z.array(CalendarDaySchema),
  observationCount: Int0,
  status: WorkspaceLessonStatusSchema,
  samples: z.array(LessonSampleSchema).default([]),
  promotedAt: TsNull,
  hardenedAt: TsNull,
  createdAt: Ts,
  updatedAt: Ts,
});
export type WorkspaceLesson = z.infer<typeof WorkspaceLessonSchema>;

export const WorkspaceSkillTelemetrySchema = z.object({
  workspaceId: Id,
  skillName: Skill,
  mountCount: Int0,
  readHitCount: Int0,
  lastMountedAt: Ts.nullable(),
  lastReadHitAt: Ts.nullable(),
  isZombieRule: z.boolean(),
});
export type WorkspaceSkillTelemetry = z.infer<typeof WorkspaceSkillTelemetrySchema>;

export const ListWorkspaceLessonsQuerySchema = z.object({
  status: WorkspaceLessonStatusSchema.optional(),
});
export const ListWorkspaceLessonsResponseSchema = z.object({
  workspaceId: Id,
  lessons: z.array(WorkspaceLessonSchema),
  counts: z.object({ observed: Int0, promotionReady: Int0, hardened: Int0, dismissed: Int0 }),
});
export type ListWorkspaceLessonsResponse = z.infer<typeof ListWorkspaceLessonsResponseSchema>;

export const AnalyzeWorkspaceLessonsRequestSchema = z.object({ nowIso: Ts.optional() }).default({});
export const AnalyzeWorkspaceLessonsResponseSchema = z.object({
  workspaceId: Id,
  analyzedSignalCount: Int0,
  lessons: z.array(WorkspaceLessonSchema),
  newlyPromotionReadyIds: z.array(Id),
});
export type AnalyzeWorkspaceLessonsResponse = z.infer<typeof AnalyzeWorkspaceLessonsResponseSchema>;

export const UpdateWorkspaceLessonStatusRequestSchema = z.object({
  status: WorkspaceLessonStatusSchema,
});
export const WorkspaceLessonResponseSchema = z.object({ lesson: WorkspaceLessonSchema });
export type WorkspaceLessonResponse = z.infer<typeof WorkspaceLessonResponseSchema>;

export const WorkspacePromptTelemetryResponseSchema = z.object({
  workspaceId: Id,
  skills: z.array(WorkspaceSkillTelemetrySchema),
  zombieSkillNames: z.array(Skill),
  totalMounts: Int0,
  totalReadHits: Int0,
  overallHitRate: P.NonNegativeFiniteNumberSchema,
});
export type WorkspacePromptTelemetryResponse = z.infer<
  typeof WorkspacePromptTelemetryResponseSchema
>;

export const LessonPromotionInboxCardSchema = z.object({
  title: Str,
  summary: Str,
  distinctDaysCount: P.PositiveSafeIntSchema,
  observationCount: P.PositiveSafeIntSchema,
  suggestedCheckScript: Str,
  howToFix: Str,
});
