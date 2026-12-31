import type {
  FileContentResponse,
  FileSearchResponse,
  FileTreeResponse,
  ImportLocalSkillsResponse,
  ScanLocalSkillsResponse,
  Skill,
  SkillDetail,
  SkillSource,
} from '@agent-delegate/contracts';

import { DaemonServiceError } from './service-errors.js';

export interface LocalFsEntryStat {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

export interface LocalFsDirEntry extends LocalFsEntryStat {
  readonly name: string;
}

export interface LocalFsPort {
  exists(targetPath: string): boolean;
  stat(targetPath: string): LocalFsEntryStat;
  lstat(targetPath: string): LocalFsEntryStat;
  realpath(targetPath: string): string;
  realpathNative(targetPath: string): string;
  accessReadExecute(targetPath: string): void;
  readFileUtf8(targetPath: string): string;
  readFileBuffer(targetPath: string): Buffer;
  readDirEntries?(dirPath: string): readonly LocalFsDirEntry[];
  unlink(targetPath: string): void;
  mkdirRecursive(dirPath: string): void;
  rmRecursiveForce(targetPath: string): void;
}

export function requireLocalFs(localFs: LocalFsPort | undefined, owner: string): LocalFsPort {
  if (localFs === undefined) {
    throw new DaemonServiceError(
      500,
      'LOCAL_FS_MISSING',
      `${owner} localFs port is not configured.`,
    );
  }
  return localFs;
}

export interface MarkdownMemoryReadResult {
  readonly contentMarkdown: string;
  readonly updatedAt: string | null;
}

export interface WriteMarkdownMemoryOptions {
  readonly noOverwrite?: boolean;
}

export interface MemoryFilesPort {
  readMarkdownMemory(filePath: string): MarkdownMemoryReadResult;
  writeMarkdownMemory(
    filePath: string,
    contentMarkdown: string,
    opts?: WriteMarkdownMemoryOptions,
  ): string;
  initializeEmptyMarkdownMemory(filePath: string): void;
  removeMemoryFileIfPresent(filePath: string, expectedParentDir: string): void;
}

export function requireMemoryFiles(
  memoryFiles: MemoryFilesPort | undefined,
  owner: string,
): MemoryFilesPort {
  if (memoryFiles === undefined) {
    throw new DaemonServiceError(
      500,
      'MEMORY_FILES_MISSING',
      `${owner} memoryFiles port is not configured.`,
    );
  }
  return memoryFiles;
}

export interface CreateSkillPortOptions {
  readonly id?: string;
  readonly source?: SkillSource;
  readonly originPath?: string | null;
  readonly emitEvents?: boolean;
  readonly skipAutoSync?: boolean;
}

export interface MutateSkillPortOptions {
  readonly emitEvents?: boolean;
  readonly skipAutoSync?: boolean;
}

export interface SkillServicePort {
  listSkills(): Skill[];
  getSkillDetail(id: string): SkillDetail;
  createSkill(rawInput: unknown, opts?: CreateSkillPortOptions): SkillDetail;
  updateSkill(id: string, rawPatch: unknown, opts?: MutateSkillPortOptions): SkillDetail;
  deleteSkill(id: string, opts?: MutateSkillPortOptions): { id: string; deleted: true };
  scanLocalSkills(rawInput?: unknown): ScanLocalSkillsResponse;
  importLocalSkills(rawInput: unknown, opts?: MutateSkillPortOptions): ImportLocalSkillsResponse;
}

export interface RawWorkspaceImageResult {
  readonly buffer: Buffer;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface WorkspaceFileQueryBase {
  readonly channelId?: string;
  readonly subtaskId?: string;
  readonly runId?: string;
}

export interface WorkspaceFileServicePort {
  getTree(
    workspaceId: string,
    query?: WorkspaceFileQueryBase & { readonly dirPath?: string },
  ): Promise<FileTreeResponse>;
  searchFiles(
    workspaceId: string,
    query?: WorkspaceFileQueryBase & { readonly q?: string; readonly limit?: number },
  ): Promise<FileSearchResponse>;
  getFileContent(
    workspaceId: string,
    query: WorkspaceFileQueryBase & { readonly path: string },
  ): Promise<FileContentResponse>;
  getRawImageFile(
    workspaceId: string,
    query: WorkspaceFileQueryBase & { readonly path: string },
  ): Promise<RawWorkspaceImageResult>;
}
