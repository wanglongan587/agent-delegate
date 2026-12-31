import type * as C from '@agent-delegate/contracts';

export interface WorkspaceCorrectionSignalPort {
  readonly source: C.LessonSignalSource;
  readonly refId: string;
  readonly observedAt: string;
  readonly filePath?: string | null;
  readonly category?: string | null;
  readonly summary: string;
}

export type UpsertWorkspaceLessonInputPort = Omit<
  C.WorkspaceLesson,
  'id' | 'rootCause' | 'samples' | 'promotedAt' | 'hardenedAt' | 'createdAt' | 'updatedAt'
> & {
  readonly id?: string;
  readonly rootCause?: string;
  readonly samples?: readonly C.LessonSample[];
  readonly promotedAt?: string | null;
  readonly hardenedAt?: string | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
};

type MountArg = { workspaceId: string; skillName: string; mountedAt: string };
type HitArg = { workspaceId: string; skillName: string; readHitAt: string };
type StatusOpts = { promotedAt?: string | null; hardenedAt?: string | null; updatedAt?: string };

export interface WorkspaceLessonsRepositoryPort {
  upsertLesson(input: UpsertWorkspaceLessonInputPort): C.WorkspaceLesson;
  findLessonById(id: string): C.WorkspaceLesson | null;
  listLessonsByWorkspace(
    wsId: string,
    opts?: { readonly status?: C.WorkspaceLessonStatus },
  ): C.WorkspaceLesson[];
  updateLessonStatus(
    id: string,
    status: C.WorkspaceLessonStatus,
    opts?: StatusOpts,
  ): C.WorkspaceLesson | null;
  recordSkillMount(input: MountArg): C.WorkspaceSkillTelemetry;
  recordSkillReadHit(input: HitArg): C.WorkspaceSkillTelemetry;
  listSkillTelemetryByWorkspace(wsId: string): C.WorkspaceSkillTelemetry[];
  listWorkspaceCorrectionSignals(
    wsId: string,
    opts?: { readonly limitPerSource?: number },
  ): WorkspaceCorrectionSignalPort[];
}
