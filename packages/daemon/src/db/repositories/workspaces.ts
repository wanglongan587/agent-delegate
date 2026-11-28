import {
  DEFAULT_TRUST_MODE,
  EntityIdSchema,
  type TrustMode,
  type Workspace,
  WorkspaceSchema,
} from '@agent-delegate/shared';
import {
  expectNullableString,
  expectString,
  parseJsonColumn,
  type SqliteStoreLike,
} from '../row-normalizer.js';

export interface CreateWorkspaceInput {
  id: string;
  name: string;
  repoPath?: string | null;
  defaultBranch?: string | null;
  defaultTrustMode?: TrustMode;
  worktreeInitHook?: string | null;
  memoryPath?: string | null;
  linkedRepoDocPaths?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateWorkspaceInput {
  name?: string;
  repoPath?: string | null;
  defaultBranch?: string | null;
  defaultTrustMode?: TrustMode;
  worktreeInitHook?: string | null;
  memoryPath?: string | null;
  linkedRepoDocPaths?: string[];
  updatedAt?: string;
}

const SELECT_WORKSPACE_COLUMNS = `
  id, name, repo_path, default_branch, default_trust_mode,
  worktree_init_hook, memory_path, linked_repo_doc_paths_json,
  created_at, updated_at
`;

function mapWorkspaceRow(row: Record<string, unknown>): Workspace {
  return WorkspaceSchema.parse({
    id: expectString(row['id'], 'id'),
    name: expectString(row['name'], 'name'),
    repoPath: expectNullableString(row['repo_path'], 'repo_path'),
    defaultBranch: expectNullableString(row['default_branch'], 'default_branch'),
    defaultTrustMode: expectString(row['default_trust_mode'], 'default_trust_mode'),
    worktreeInitHook: expectNullableString(row['worktree_init_hook'], 'worktree_init_hook'),
    memoryPath: expectNullableString(row['memory_path'], 'memory_path'),
    linkedRepoDocPaths: parseJsonColumn<unknown>(
      row['linked_repo_doc_paths_json'],
      'linked_repo_doc_paths_json',
    ),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class WorkspacesRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateWorkspaceInput): Workspace {
    const now = new Date().toISOString();
    const parsed = WorkspaceSchema.parse({
      id: input.id,
      name: input.name,
      repoPath: input.repoPath ?? null,
      defaultBranch: input.defaultBranch ?? null,
      defaultTrustMode: input.defaultTrustMode ?? DEFAULT_TRUST_MODE,
      worktreeInitHook: input.worktreeInitHook ?? null,
      memoryPath: input.memoryPath ?? null,
      linkedRepoDocPaths: input.linkedRepoDocPaths ?? [],
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    });

    this.store.run(
      `INSERT INTO workspaces (
        id, name, repo_path, default_branch, default_trust_mode,
        worktree_init_hook, memory_path, linked_repo_doc_paths_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.name,
      parsed.repoPath,
      parsed.defaultBranch,
      parsed.defaultTrustMode,
      parsed.worktreeInitHook,
      parsed.memoryPath,
      JSON.stringify(parsed.linkedRepoDocPaths),
      parsed.createdAt,
      parsed.updatedAt,
    );
    return parsed;
  }

  findById(id: string): Workspace | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_WORKSPACE_COLUMNS} FROM workspaces WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapWorkspaceRow(row);
  }

  list(): Workspace[] {
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_WORKSPACE_COLUMNS} FROM workspaces ORDER BY created_at ASC, id ASC`,
    );
    return rows.map(mapWorkspaceRow);
  }

  update(id: string, patch: UpdateWorkspaceInput): Workspace | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const merged = WorkspaceSchema.parse({
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.repoPath !== undefined ? { repoPath: patch.repoPath } : {}),
        ...(patch.defaultBranch !== undefined ? { defaultBranch: patch.defaultBranch } : {}),
        ...(patch.defaultTrustMode !== undefined
          ? { defaultTrustMode: patch.defaultTrustMode }
          : {}),
        ...(patch.worktreeInitHook !== undefined
          ? { worktreeInitHook: patch.worktreeInitHook }
          : {}),
        ...(patch.memoryPath !== undefined ? { memoryPath: patch.memoryPath } : {}),
        ...(patch.linkedRepoDocPaths !== undefined
          ? { linkedRepoDocPaths: patch.linkedRepoDocPaths }
          : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });

      this.store.run(
        `UPDATE workspaces
         SET name = ?, repo_path = ?, default_branch = ?, default_trust_mode = ?,
             worktree_init_hook = ?, memory_path = ?, linked_repo_doc_paths_json = ?,
             updated_at = ?
         WHERE id = ?`,
        merged.name,
        merged.repoPath,
        merged.defaultBranch,
        merged.defaultTrustMode,
        merged.worktreeInitHook,
        merged.memoryPath,
        JSON.stringify(merged.linkedRepoDocPaths),
        merged.updatedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM workspaces WHERE id = ?', validId);
    return res.changes > 0;
  }
}
