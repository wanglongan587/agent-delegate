import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const E2E_ROOT = path.join(REPO_ROOT, 'tests/e2e');

export const CLI_BIN = path.join(REPO_ROOT, 'packages/daemon/bin/agent-delegate.js');
export const SUBREAPER_SCRIPT = path.join(
  REPO_ROOT,
  'packages/daemon/scripts/subreaper-wrapper.py',
);
export const TEST_HARNESS_DIR = path.join(REPO_ROOT, 'packages/test-kit/fake-bins');

export const FAKE_BINS = Object.freeze({
  claude: path.join(TEST_HARNESS_DIR, 'fake-claude'),
  codex: path.join(TEST_HARNESS_DIR, 'fake-codex'),
  opencode: path.join(TEST_HARNESS_DIR, 'fake-opencode'),
  pi: path.join(TEST_HARNESS_DIR, 'fake-pi'),
  agy: path.join(TEST_HARNESS_DIR, 'fake-agy'),
});

export const SHARED_DIST_INDEX = path.join(REPO_ROOT, 'packages/contracts/dist/index.js');
export const SHARED_DIST_DTS = path.join(REPO_ROOT, 'packages/contracts/dist/index.d.ts');
export const DAEMON_DIST_INDEX = path.join(REPO_ROOT, 'packages/daemon/dist/index.js');
export const WEB_DIST_INDEX = path.join(REPO_ROOT, 'packages/web/dist/index.js');

export const LEGACY_V1_TAG = 'v1.0.0';
export const LEGACY_V1_TAG_COMMIT = 'dbe6bcb9d4a532de7483b80d841174e9136f5bda';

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
  'sessions',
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
