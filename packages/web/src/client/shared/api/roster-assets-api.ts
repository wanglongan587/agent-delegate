import type {
  AgentMemoResponse,
  DeleteRosterAgentResponse,
  DeleteSkillResponse,
  ImportLocalSkillsResponse,
  InitPresetsResponse,
  ListRosterAgentsQuery,
  ListRosterAgentsResponse,
  ListSkillsResponse,
  RosterAgentResponse,
  ScanLocalSkillsRequest,
  ScanLocalSkillsResponse,
  SkillDetailResponse,
  UpdateAgentMemoRequest,
  UpdateRosterAgentRequest,
  UpdateSkillRequest,
} from '@agent-delegate/contracts';
import type {
  CreateRosterAgentInput,
  CreateSkillInput,
  ImportLocalSkillsInput,
  InitPresetsInput,
} from './api-types.js';
import { buildQueryString, type DaemonHttpTransport } from './http-transport.js';

export function createRosterAndAssetsApi(transport: DaemonHttpTransport) {
  return {
    listRosterAgents(query?: ListRosterAgentsQuery): Promise<ListRosterAgentsResponse> {
      const qs = buildQueryString({
        enabledOnly: query?.enabledOnly,
        adapterId: query?.adapterId,
      });
      return transport.request<ListRosterAgentsResponse>('GET', `/api/roster-agents${qs}`);
    },
    createRosterAgent(body: CreateRosterAgentInput): Promise<RosterAgentResponse> {
      return transport.request<RosterAgentResponse>('POST', '/api/roster-agents', body);
    },
    getRosterAgent(id: string): Promise<RosterAgentResponse> {
      return transport.request<RosterAgentResponse>(
        'GET',
        `/api/roster-agents/${encodeURIComponent(id)}`,
      );
    },
    updateRosterAgent(id: string, body: UpdateRosterAgentRequest): Promise<RosterAgentResponse> {
      return transport.request<RosterAgentResponse>(
        'PATCH',
        `/api/roster-agents/${encodeURIComponent(id)}`,
        body,
      );
    },
    deleteRosterAgent(id: string): Promise<DeleteRosterAgentResponse> {
      return transport.request<DeleteRosterAgentResponse>(
        'DELETE',
        `/api/roster-agents/${encodeURIComponent(id)}`,
      );
    },
    getAgentMemo(id: string): Promise<AgentMemoResponse> {
      return transport.request<AgentMemoResponse>(
        'GET',
        `/api/roster-agents/${encodeURIComponent(id)}/memo`,
      );
    },
    updateAgentMemo(id: string, body: UpdateAgentMemoRequest): Promise<AgentMemoResponse> {
      return transport.request<AgentMemoResponse>(
        'PUT',
        `/api/roster-agents/${encodeURIComponent(id)}/memo`,
        body,
      );
    },
    listSkills(): Promise<ListSkillsResponse> {
      return transport.request<ListSkillsResponse>('GET', '/api/skills');
    },
    createSkill(body: CreateSkillInput): Promise<SkillDetailResponse> {
      return transport.request<SkillDetailResponse>('POST', '/api/skills', body);
    },
    scanSkills(body?: ScanLocalSkillsRequest): Promise<ScanLocalSkillsResponse> {
      return transport.request<ScanLocalSkillsResponse>('POST', '/api/skills/scan', body ?? {});
    },
    importSkills(body: ImportLocalSkillsInput): Promise<ImportLocalSkillsResponse> {
      return transport.request<ImportLocalSkillsResponse>('POST', '/api/skills/import', body);
    },
    getSkill(id: string): Promise<SkillDetailResponse> {
      return transport.request<SkillDetailResponse>('GET', `/api/skills/${encodeURIComponent(id)}`);
    },
    updateSkill(id: string, body: UpdateSkillRequest): Promise<SkillDetailResponse> {
      return transport.request<SkillDetailResponse>(
        'PATCH',
        `/api/skills/${encodeURIComponent(id)}`,
        body,
      );
    },
    deleteSkill(id: string): Promise<DeleteSkillResponse> {
      return transport.request<DeleteSkillResponse>(
        'DELETE',
        `/api/skills/${encodeURIComponent(id)}`,
      );
    },
    initPresets(body?: InitPresetsInput): Promise<InitPresetsResponse> {
      return transport.request<InitPresetsResponse>('POST', '/api/presets/init', body ?? {});
    },
  };
}
