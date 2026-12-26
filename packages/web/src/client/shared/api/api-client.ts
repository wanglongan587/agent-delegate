import {
  ApiClientError,
  type ApiClientOptions,
  type CreateRosterAgentInput,
  type CreateSkillInput,
  type CreateWorkspaceInput,
  type DaemonShutdownResponse,
  type FetchLike,
  type ImportLocalSkillItemInput,
  type ImportLocalSkillsInput,
  type InitPresetsInput,
  type SyncWorkspaceMemoryInput,
} from './api-types.js';
import { createChannelsAndRoomsApi } from './channels-rooms-api.js';
import {
  clearBlobObjectUrlCache,
  DaemonHttpTransport,
  getCachedBlobObjectUrl,
  putCachedBlobObjectUrl,
} from './http-transport.js';
import { createPlansRunsAndDiffApi } from './plans-runs-diff-api.js';
import { createRosterAndAssetsApi } from './roster-assets-api.js';
import { createWorkspacesAndRuntimeApi } from './workspaces-api.js';

export {
  ApiClientError,
  type ApiClientOptions,
  clearBlobObjectUrlCache,
  type CreateRosterAgentInput,
  type CreateSkillInput,
  type CreateWorkspaceInput,
  type DaemonShutdownResponse,
  type FetchLike,
  getCachedBlobObjectUrl,
  type ImportLocalSkillItemInput,
  type ImportLocalSkillsInput,
  type InitPresetsInput,
  putCachedBlobObjectUrl,
  type SyncWorkspaceMemoryInput,
};

type WorkspacesApi = ReturnType<typeof createWorkspacesAndRuntimeApi>;
type ChannelsApi = ReturnType<typeof createChannelsAndRoomsApi>;
type PlansRunsDiffApi = ReturnType<typeof createPlansRunsAndDiffApi>;
type RosterAssetsApi = ReturnType<typeof createRosterAndAssetsApi>;

export type DaemonApiOperations = WorkspacesApi &
  ChannelsApi &
  PlansRunsDiffApi &
  RosterAssetsApi;

export type ApiClient = DaemonApiOperations & {
  getBaseUrl(): string;
  setBaseUrl(baseUrl: string): void;
};

class ApiClientImpl {
  private readonly transport: DaemonHttpTransport;

  constructor(options: ApiClientOptions) {
    this.transport = new DaemonHttpTransport(options);
    Object.assign(
      this,
      createWorkspacesAndRuntimeApi(this.transport),
      createChannelsAndRoomsApi(this.transport),
      createPlansRunsAndDiffApi(this.transport),
      createRosterAndAssetsApi(this.transport),
    );
  }

  getBaseUrl(): string {
    return this.transport.getBaseUrl();
  }

  setBaseUrl(baseUrl: string): void {
    this.transport.setBaseUrl(baseUrl);
  }
}

export const ApiClient: new (options: ApiClientOptions) => ApiClient =
  ApiClientImpl as unknown as new (options: ApiClientOptions) => ApiClient;
