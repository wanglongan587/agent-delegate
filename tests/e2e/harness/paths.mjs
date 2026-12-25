import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const E2E_ROOT = path.join(REPO_ROOT, 'tests/e2e');

export const CLI_BIN = path.join(REPO_ROOT, 'packages/daemon/bin/agent-delegate.js');
export const SUBREAPER_SCRIPT = path.join(REPO_ROOT, 'packages/daemon/scripts/subreaper-wrapper.py');
export const TEST_HARNESS_DIR = path.join(REPO_ROOT, 'packages/daemon/test-harness');

export const FAKE_BINS = Object.freeze({
  claude: path.join(TEST_HARNESS_DIR, 'fake-claude'),
  codex: path.join(TEST_HARNESS_DIR, 'fake-codex'),
  opencode: path.join(TEST_HARNESS_DIR, 'fake-opencode'),
  pi: path.join(TEST_HARNESS_DIR, 'fake-pi'),
  agy: path.join(TEST_HARNESS_DIR, 'fake-agy'),
});

export const SHARED_DIST_INDEX = path.join(REPO_ROOT, 'packages/shared/dist/index.js');
export const SHARED_DIST_DTS = path.join(REPO_ROOT, 'packages/shared/dist/index.d.ts');
export const DAEMON_DIST_INDEX = path.join(REPO_ROOT, 'packages/daemon/dist/index.js');
export const WEB_DIST_INDEX = path.join(REPO_ROOT, 'packages/web/dist/index.js');

export const LEGACY_V1_TAG = 'v1.0.0';
export const LEGACY_V1_TAG_COMMIT = 'dbe6bcb9d4a532de7483b80d841174e9136f5bda';

export const PRESERVED_READONLY_FILES = Object.freeze([
  Object.freeze({ relPath: '.gitattributes', sha1: '6313b56c57848efce05faa7aa7e901ccfc2886ea' }),
  Object.freeze({ relPath: 'GLOSSARY.md', sha1: '2cd3369a64241978a98a7cfa07854e790e702a74' }),
  Object.freeze({
    relPath: 'docs/adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md',
    sha1: '99d228e42d499e44a03e5e32ca4476aaf0179df5',
  }),
  Object.freeze({
    relPath: 'docs/adr/0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md',
    sha1: '5e981f0d42ecd73506af1a6ead0d43ba316834a9',
  }),
  Object.freeze({
    relPath: 'docs/adr/0003-bidirectional-cli-drivers-and-external-sandbox-injection.md',
    sha1: '7038fef4ba951481468e2643ce1750553b2a24b0',
  }),
  Object.freeze({
    relPath: 'docs/adr/0004-two-tier-git-worktrees-with-planner-integration-branch.md',
    sha1: '6fb084d0b3324474ca396d3af8eb3792f8387932',
  }),
  Object.freeze({
    relPath: 'docs/adr/0005-tiered-group-routing-and-delta-session-envelopes.md',
    sha1: '1cbe2ca7b9521e07df48bc4bb2c38caf7b7eb8ff',
  }),
  Object.freeze({
    relPath: 'docs/adr/0006-zero-native-workbench-and-runtime-refinements.md',
    sha1: 'e4d89dd0cded06a641f2e77709547417774cdd44',
  }),
]);

export const FORBIDDEN_SPEC_LEGACY_TOKENS = Object.freeze([
  'Fastify',
  'Hono',
  'Vite',
  'Tailwind CSS',
  'shadcn/ui',
]);

export const REMOVED_PROCESS_FILES = Object.freeze([
  'docs/handoff/teamwork-state.tar.gz',
  'scripts/restore-teamwork-state.sh',
  'HANDOFF.md',
  'PROJECT.md',
  'TEST_INFRA.md',
  'TEST_READY.md',
]);

export const REMOVED_LEGACY_FILES = Object.freeze([
  'agent-delegate',
  'delegate.py',
  'adapters.py',
  'quota.py',
  'runner.py',
  'smoke_test.py',
  'test_pi.py',
  'config.example.json',
  'install.sh',
  'install.ps1',
]);

export const REQUIRED_STATE_SUBDIRS = Object.freeze([
  'skills',
  'memories',
  'memories/workspaces',
  'memories/agents',
  'sandboxes',
  'worktrees',
  'worktrees/integration',
  'worktrees/subtasks',
  'logs',
]);

export const REQUIRED_SQLITE_TABLES = Object.freeze([
  'schema_migrations',
  'events_log',
  'process_runs',
  'workspaces',
  'roster_agents',
  'skills_index',
  'channels',
  'channel_members',
  'messages',
  'room_agent_sessions',
  'requirement_cards',
  'execution_plans',
  'subtasks',
  'subtask_runs',
  'permission_requests',
]);
