import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AgentMemoResponseSchema,
  DeleteRosterAgentResponseSchema,
  DeleteSkillResponseSchema,
  DeleteWorkspaceResponseSchema,
  ImportLocalSkillsResponseSchema,
  InitPresetsResponseSchema,
  ListRosterAgentsResponseSchema,
  ListSkillsResponseSchema,
  ListWorkspacesResponseSchema,
  MAX_MEMORY_MARKDOWN_BYTES,
  RosterAgentResponseSchema,
  ScanLocalSkillsResponseSchema,
  SkillDetailResponseSchema,
  SyncWorkspaceMemoryResponseSchema,
  WorkspaceMemoryResponseSchema,
  WorkspaceResponseSchema,
} from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import { createM3Routes, type M3RouteDeps } from './index.js';
import {
  cleanupDir,
  collectWsFrames,
  createTempGitRepo,
  isTerminal,
  listEvents,
  m3Api,
  makeIsolatedEnv,
  rawM3HttpRequest,
  type IsolatedEnv,
  waitForRunStatus,
} from '@agent-delegate/test-kit';
import type { RunningDaemonHandle } from '../../composition/daemon-serve-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

interface ApiErrorBody {
  code: string;
  message: string;
  error: string;
  details?: unknown;
}

describe('W2-M3 REST API routes + EventBus + Startup Preset Seeding', { timeout: 180_000 }, () => {
  it('enforces 401 without bearer token and 403 bad Host/Origin on every M3 endpoint', async () => {
    const iso = makeIsolatedEnv('ad-m3routes-auth-');
    const handle = await startM5Daemon(iso);
    try {
      // Verify createM3Routes export is wired with M3RouteDeps shape.
      assert.equal(typeof createM3Routes, 'function');
      const _typeCheck: (deps: M3RouteDeps) => unknown = createM3Routes;
      assert.ok(_typeCheck);

      const endpoints = [
        ['GET', '/api/workspaces'],
        ['POST', '/api/workspaces'],
        ['GET', '/api/workspaces/ws_1'],
        ['PATCH', '/api/workspaces/ws_1'],
        ['DELETE', '/api/workspaces/ws_1'],
        ['GET', '/api/workspaces/ws_1/memory'],
        ['PUT', '/api/workspaces/ws_1/memory'],
        ['POST', '/api/workspaces/ws_1/memory/sync'],
        ['GET', '/api/roster-agents'],
        ['POST', '/api/roster-agents'],
        ['GET', '/api/roster-agents/agent_1'],
        ['PATCH', '/api/roster-agents/agent_1'],
        ['DELETE', '/api/roster-agents/agent_1'],
        ['GET', '/api/roster-agents/agent_1/memo'],
        ['PUT', '/api/roster-agents/agent_1/memo'],
        ['GET', '/api/skills'],
        ['POST', '/api/skills'],
        ['POST', '/api/skills/scan'],
        ['POST', '/api/skills/import'],
        ['GET', '/api/skills/skill_1'],
        ['PATCH', '/api/skills/skill_1'],
        ['DELETE', '/api/skills/skill_1'],
        ['POST', '/api/presets/init'],
        ['GET', '/api/room-templates'],
        ['GET', '/api/scenarios'],
      ] as const;

      for (const [method, p] of endpoints) {
        const res = await rawM3HttpRequest(handle, { method, path: p });
        assert.equal(
          res.status,
          401,
          `${method} ${p} must reject unauthenticated requests with 401`,
        );
      }

      const badHost = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: '/api/workspaces',
        headers: { Authorization: `Bearer ${handle.daemonToken}`, Host: 'evil.example.com' },
      });
      assert.equal(badHost.status, 403);

      const badOrigin = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: '/api/room-templates',
        headers: {
          Authorization: `Bearer ${handle.daemonToken}`,
          Origin: 'https://evil.example.com',
        },
      });
      assert.equal(badOrigin.status, 403);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('Workspaces CRUD (git-bound + repo-less), memory read/write + 1 MiB cap + repo sync + WS events', async () => {
    const iso = makeIsolatedEnv('ad-m3routes-ws-');
    const handle = await startM5Daemon(iso);
    try {
      let stopWs!: () => void;
      const wsStopped = new Promise<void>((r) => {
        stopWs = r;
      });
      const framesPromise = collectWsFrames(handle.address.baseUrl, handle.daemonToken, wsStopped);

      const repoDir = createTempGitRepo(iso.tmp, 'sample-repo', 'develop');
      const notGitDir = path.join(iso.tmp, 'plain-dir');
      fs.mkdirSync(notGitDir, { recursive: true });

      // Invalid non-git repoPath -> 400 NOT_A_GIT_REPO
      const origWrite = process.stderr.write;
      const capturedDiag: string[] = [];
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        capturedDiag.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write;
      let notGitRes: { status: number; body: ApiErrorBody };
      try {
        notGitRes = await m3Api<ApiErrorBody>(handle, 'POST', '/api/workspaces', {
          name: 'Bad Git',
          repoPath: notGitDir,
        });
      } finally {
        process.stderr.write = origWrite;
      }
      assert.equal(notGitRes.status, 400);
      assert.equal(notGitRes.body.code, 'NOT_A_GIT_REPO');
      assert.match(capturedDiag.join(''), /code=NOT_A_GIT_REPO/);

      // Repo-less rejecting defaultBranch -> 400 INVALID_BODY
      const badRepoLess = await m3Api<ApiErrorBody>(handle, 'POST', '/api/workspaces', {
        name: 'Bad RepoLess',
        repoPath: null,
        defaultBranch: 'main',
      });
      assert.equal(badRepoLess.status, 400);
      assert.equal(badRepoLess.body.code, 'INVALID_BODY');

      // Create git-bound workspace (auto-detects 'develop')
      const createdGit = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
        name: 'Git Workspace',
        repoPath: repoDir,
      });
      assert.equal(createdGit.status, 201);
      const gitWs = WorkspaceResponseSchema.parse(createdGit.body).workspace;
      assert.equal(gitWs.defaultBranch, 'develop');
      assert.equal(gitWs.repoPath, fs.realpathSync(repoDir));

      // Create repo-less workspace
      const createdRepoLess = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
        name: 'RepoLess Space',
        repoPath: null,
      });
      assert.equal(createdRepoLess.status, 201);
      const repoLessWs = WorkspaceResponseSchema.parse(createdRepoLess.body).workspace;
      assert.equal(repoLessWs.kind, 'virtual');
      assert.equal(repoLessWs.repoPath, null);
      assert.equal(repoLessWs.defaultBranch, null);

      // Zero-config { path } import for Git repo and non-Git folder workspace
      fs.writeFileSync(path.join(repoDir, '.worktreeinclude'), '.env.local\n', 'utf8');
      fs.writeFileSync(path.join(notGitDir, 'CLAUDE.md'), '# Folder Doc\n', 'utf8');

      const importedGitRes = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
        path: repoDir,
      });
      assert.equal(importedGitRes.status, 201);
      const importedGitWs = WorkspaceResponseSchema.parse(importedGitRes.body).workspace;
      assert.equal(importedGitWs.kind, 'git');
      assert.equal(importedGitWs.name, 'sample-repo');
      assert.deepEqual(importedGitWs.worktreeInclude, ['.env.local']);

      const importedFolderRes = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
        path: notGitDir,
      });
      assert.equal(importedFolderRes.status, 201);
      const importedFolderWs = WorkspaceResponseSchema.parse(importedFolderRes.body).workspace;
      assert.equal(importedFolderWs.kind, 'folder');
      assert.equal(importedFolderWs.name, 'plain-dir');
      assert.equal(importedFolderWs.defaultBranch, null);
      assert.deepEqual(importedFolderWs.linkedRepoDocPaths, ['CLAUDE.md']);

      // List + Get + Patch
      const listed = await m3Api<unknown>(handle, 'GET', '/api/workspaces');
      assert.equal(listed.status, 200);
      assert.equal(ListWorkspacesResponseSchema.parse(listed.body).workspaces.length, 4);

      const got = await m3Api<unknown>(handle, 'GET', `/api/workspaces/${gitWs.id}`);
      assert.equal(got.status, 200);
      assert.equal(WorkspaceResponseSchema.parse(got.body).workspace.id, gitWs.id);

      const missing = await m3Api<ApiErrorBody>(handle, 'GET', '/api/workspaces/ws_missing');
      assert.equal(missing.status, 404);
      assert.equal(missing.body.code, 'WORKSPACE_NOT_FOUND');

      const patched = await m3Api<unknown>(handle, 'PATCH', `/api/workspaces/${gitWs.id}`, {
        name: 'Git Workspace Renamed',
        defaultTrustMode: 'strict',
      });
      assert.equal(patched.status, 200);
      assert.equal(
        WorkspaceResponseSchema.parse(patched.body).workspace.name,
        'Git Workspace Renamed',
      );

      // Memory GET/PUT + 1 MiB cap
      const memInit = await m3Api<unknown>(handle, 'GET', `/api/workspaces/${gitWs.id}/memory`);
      assert.equal(memInit.status, 200);
      assert.equal(WorkspaceMemoryResponseSchema.parse(memInit.body).memory.contentMarkdown, '');

      const exact1MiB = 'a'.repeat(MAX_MEMORY_MARKDOWN_BYTES);
      const put1MiB = await m3Api<unknown>(handle, 'PUT', `/api/workspaces/${gitWs.id}/memory`, {
        contentMarkdown: exact1MiB,
      });
      assert.equal(put1MiB.status, 200);
      assert.equal(
        WorkspaceMemoryResponseSchema.parse(put1MiB.body).memory.contentMarkdown.length,
        MAX_MEMORY_MARKDOWN_BYTES,
      );

      const over1MiB = await m3Api<ApiErrorBody>(
        handle,
        'PUT',
        `/api/workspaces/${gitWs.id}/memory`,
        {
          contentMarkdown: 'a'.repeat(MAX_MEMORY_MARKDOWN_BYTES + 1),
        },
      );
      assert.equal(over1MiB.status, 400);
      assert.equal(over1MiB.body.code, 'MEMORY_TOO_LARGE');

      // Memory sync: to_repo & from_repo + repo-less refusal + symlink escape refusal
      const putMem = await m3Api<unknown>(handle, 'PUT', `/api/workspaces/${gitWs.id}/memory`, {
        contentMarkdown: '# Repo Guidelines\nAlways test.\n',
      });
      assert.equal(putMem.status, 200);

      const syncTo = await m3Api<unknown>(
        handle,
        'POST',
        `/api/workspaces/${gitWs.id}/memory/sync`,
        {
          direction: 'to_repo',
          repoDocPath: 'AGENTS.md',
          linkPath: true,
        },
      );
      assert.equal(syncTo.status, 200);
      const syncToParsed = SyncWorkspaceMemoryResponseSchema.parse(syncTo.body);
      assert.equal(syncToParsed.direction, 'to_repo');
      assert.ok(syncToParsed.workspace.linkedRepoDocPaths.includes('AGENTS.md'));
      assert.equal(
        fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8'),
        '# Repo Guidelines\nAlways test.\n',
      );

      fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Updated From Repo\nRule 2.\n', 'utf8');
      const syncFrom = await m3Api<unknown>(
        handle,
        'POST',
        `/api/workspaces/${gitWs.id}/memory/sync`,
        {
          direction: 'from_repo',
        },
      );
      assert.equal(syncFrom.status, 200);
      assert.equal(
        SyncWorkspaceMemoryResponseSchema.parse(syncFrom.body).memory.contentMarkdown,
        '# Updated From Repo\nRule 2.\n',
      );

      // Repo-less sync -> 400 NOT_GIT_BOUND
      const syncRepoLess = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${repoLessWs.id}/memory/sync`,
        {
          direction: 'from_repo',
        },
      );
      assert.equal(syncRepoLess.status, 400);
      assert.equal(syncRepoLess.body.code, 'NOT_GIT_BOUND');

      // Symlink escape on sync -> 400 SYMLINK_REJECTED
      if (process.platform === 'win32') {
        const outsideDir = path.join(iso.tmp, 'outside-dir');
        fs.mkdirSync(outsideDir, { recursive: true });
        fs.writeFileSync(path.join(outsideDir, 'ESCAPE.md'), 'secret', 'utf8');
        fs.symlinkSync(outsideDir, path.join(repoDir, 'escape-dir'), 'junction');
        const syncEscape = await m3Api<ApiErrorBody>(
          handle,
          'POST',
          `/api/workspaces/${gitWs.id}/memory/sync`,
          {
            direction: 'from_repo',
            repoDocPath: 'escape-dir/ESCAPE.md',
          },
        );
        assert.equal(syncEscape.status, 400);
        assert.equal(syncEscape.body.code, 'SYMLINK_REJECTED');
      } else {
        const outsideDoc = path.join(iso.tmp, 'outside.md');
        fs.writeFileSync(outsideDoc, 'secret', 'utf8');
        fs.symlinkSync(outsideDoc, path.join(repoDir, 'ESCAPE.md'));
        const syncEscape = await m3Api<ApiErrorBody>(
          handle,
          'POST',
          `/api/workspaces/${gitWs.id}/memory/sync`,
          {
            direction: 'from_repo',
            repoDocPath: 'ESCAPE.md',
          },
        );
        assert.equal(syncEscape.status, 400);
        assert.equal(syncEscape.body.code, 'SYMLINK_REJECTED');
      }

      // Delete workspace -> removes memory file
      const deleted = await m3Api<unknown>(handle, 'DELETE', `/api/workspaces/${gitWs.id}`);
      assert.equal(deleted.status, 200);
      assert.deepEqual(DeleteWorkspaceResponseSchema.parse(deleted.body), {
        id: gitWs.id,
        deleted: true,
      });
      assert.equal(fs.existsSync(gitWs.memoryPath!), false);

      stopWs();
      const frames = await framesPromise;
      const types = frames.map((f) => f.event_type);
      for (const expected of [
        'workspace.created',
        'workspace.updated',
        'workspace.memory_updated',
        'workspace.deleted',
      ]) {
        assert.ok(
          types.includes(expected),
          `Expected WS frame ${expected}, got ${types.join(', ')}`,
        );
      }
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('RosterAgents CRUD, query filters, 409 FK conflict, memo, Skills CRUD/scan/import, Presets & RoomTemplates', async () => {
    const iso = makeIsolatedEnv('ad-m3routes-roster-skills-');
    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({ env: iso.env, userHomeDir: iso.home })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });
    try {
      assert.ok(bundle !== undefined);
      // Wait for startup preset initialization to finish before asserting zero startup events.
      await bundle.presets.whenIdle();
      const startupEvents = await listEvents(handle);
      assert.equal(
        startupEvents.length,
        0,
        `Startup preset seeding must emit 0 events_log rows (Wave 1 seq_id invariant), got ${JSON.stringify(startupEvents)}`,
      );

      let stopWs!: () => void;
      const wsStopped = new Promise<void>((r) => {
        stopWs = r;
      });
      const framesPromise = collectWsFrames(handle.address.baseUrl, handle.daemonToken, wsStopped);

      // Explicit POST /api/presets/init -> idempotent, emits events, preserves user edits
      const init1 = await m3Api<unknown>(handle, 'POST', '/api/presets/init', {});
      assert.equal(init1.status, 200);
      const init1Parsed = InitPresetsResponseSchema.parse(init1.body);
      assert.ok(init1Parsed.skills.length >= 3);
      assert.equal(init1Parsed.agents.length, 7);

      // Modify a preset agent, then re-run POST /api/presets/init -> must NOT overwrite user edit
      const plannerPreset = init1Parsed.agents.find((a) => a.id === 'preset_main_planner')!;
      const patchPreset = await m3Api<unknown>(
        handle,
        'PATCH',
        `/api/roster-agents/${plannerPreset.id}`,
        {
          displayName: 'Custom Main Planner',
        },
      );
      assert.equal(patchPreset.status, 200);
      const init2 = await m3Api<unknown>(handle, 'POST', '/api/presets/init');
      assert.equal(init2.status, 200);
      const init2Parsed = InitPresetsResponseSchema.parse(init2.body);
      assert.equal(
        init2Parsed.agents.find((a) => a.id === plannerPreset.id)?.displayName,
        'Custom Main Planner',
      );

      // Skills CRUD: create -> 409 duplicate -> get detail -> patch -> scan -> import -> delete (prunes agent.skillIds)
      const createSkill = await m3Api<unknown>(handle, 'POST', '/api/skills', {
        name: 'custom-lint',
        description: 'Custom lint rule',
        contentMarkdown: '# Custom Lint\nCheck everything.',
        templates: [{ relativePath: 'templates/rule.txt', content: 'strict=true\n' }],
      });
      assert.equal(createSkill.status, 201);
      const createdSkill = SkillDetailResponseSchema.parse(createSkill.body).skill;
      assert.deepEqual(createdSkill.templateFiles, ['templates/rule.txt']);

      const dupSkill = await m3Api<ApiErrorBody>(handle, 'POST', '/api/skills', {
        name: 'custom-lint',
        contentMarkdown: 'dup',
      });
      assert.equal(dupSkill.status, 409);
      assert.equal(dupSkill.body.code, 'SKILL_ALREADY_EXISTS');

      const getSkill = await m3Api<unknown>(handle, 'GET', `/api/skills/${createdSkill.id}`);
      assert.equal(getSkill.status, 200);
      assert.equal(SkillDetailResponseSchema.parse(getSkill.body).skill.name, 'custom-lint');

      const listSkills = await m3Api<unknown>(handle, 'GET', '/api/skills');
      assert.equal(listSkills.status, 200);
      assert.ok(
        ListSkillsResponseSchema.parse(listSkills.body).skills.some(
          (s) => s.id === createdSkill.id,
        ),
      );

      const patchSkill = await m3Api<unknown>(handle, 'PATCH', `/api/skills/${createdSkill.id}`, {
        description: 'Updated lint rule',
      });
      assert.equal(patchSkill.status, 200);
      assert.equal(
        SkillDetailResponseSchema.parse(patchSkill.body).skill.description,
        'Updated lint rule',
      );

      // Local skill scan + import from isolated home
      const localSkillDir = path.join(iso.home, '.claude', 'skills', 'local-scanned');
      fs.mkdirSync(localSkillDir, { recursive: true });
      fs.writeFileSync(
        path.join(localSkillDir, 'SKILL.md'),
        '---\nname: local-scanned\ndescription: Scanned from home\n---\nBody text.\n',
        'utf8',
      );
      const scanRes = await m3Api<unknown>(handle, 'POST', '/api/skills/scan', {});
      assert.equal(scanRes.status, 200);
      const scanned = ScanLocalSkillsResponseSchema.parse(scanRes.body);
      const candidate = scanned.candidates.find((c) => c.name === 'local-scanned');
      assert.ok(candidate !== undefined && candidate.valid);

      const importRes = await m3Api<unknown>(handle, 'POST', '/api/skills/import', {
        items: [{ sourcePath: candidate.sourceDir }],
      });
      assert.equal(importRes.status, 200);
      const imported = ImportLocalSkillsResponseSchema.parse(importRes.body).imported;
      assert.equal(imported.length, 1);
      assert.equal(imported[0]?.source, 'imported');

      // Duplicate import without overwrite -> 409
      const dupImport = await m3Api<ApiErrorBody>(handle, 'POST', '/api/skills/import', {
        items: [{ sourcePath: candidate.sourceDir, overwrite: false }],
      });
      assert.equal(dupImport.status, 409);
      assert.equal(dupImport.body.code, 'SKILL_ALREADY_EXISTS');

      // RosterAgent CRUD + query filter + duplicate query param -> 400
      const createAgent = await m3Api<unknown>(handle, 'POST', '/api/roster-agents', {
        displayName: 'API Test Agent',
        adapterId: 'claude-code',
        personaPrompt: 'Always respond concisely.',
        skillIds: [createdSkill.id],
        defaultTrustMode: 'strict',
        enabled: true,
      });
      assert.equal(createAgent.status, 201);
      const agent = RosterAgentResponseSchema.parse(createAgent.body).agent;

      const filtered = await m3Api<unknown>(
        handle,
        'GET',
        '/api/roster-agents?enabledOnly=true&adapterId=claude-code',
      );
      assert.equal(filtered.status, 200);
      assert.ok(
        ListRosterAgentsResponseSchema.parse(filtered.body).agents.some((a) => a.id === agent.id),
      );

      const dupQuery = await m3Api<ApiErrorBody>(
        handle,
        'GET',
        '/api/roster-agents?enabledOnly=true&enabledOnly=false',
      );
      assert.equal(dupQuery.status, 400);
      assert.equal(dupQuery.body.code, 'INVALID_QUERY');

      // Delete skill -> prunes agent.skillIds cleanly
      const delSkill = await m3Api<unknown>(handle, 'DELETE', `/api/skills/${createdSkill.id}`);
      assert.equal(delSkill.status, 200);
      assert.deepEqual(DeleteSkillResponseSchema.parse(delSkill.body), {
        id: createdSkill.id,
        deleted: true,
      });

      const agentAfterSkillDel = await m3Api<unknown>(
        handle,
        'GET',
        `/api/roster-agents/${agent.id}`,
      );
      assert.deepEqual(RosterAgentResponseSchema.parse(agentAfterSkillDel.body).agent.skillIds, []);

      // Agent Memo GET/PUT + 1 MiB check
      const memoPut = await m3Api<unknown>(handle, 'PUT', `/api/roster-agents/${agent.id}/memo`, {
        contentMarkdown: '# Agent Notes\nRemember test hygiene.\n',
      });
      assert.equal(memoPut.status, 200);
      assert.equal(
        AgentMemoResponseSchema.parse(memoPut.body).memo.contentMarkdown,
        '# Agent Notes\nRemember test hygiene.\n',
      );
      const memoGet = await m3Api<unknown>(handle, 'GET', `/api/roster-agents/${agent.id}/memo`);
      assert.equal(memoGet.status, 200);
      assert.equal(
        AgentMemoResponseSchema.parse(memoGet.body).memo.contentMarkdown,
        '# Agent Notes\nRemember test hygiene.\n',
      );

      // POST /api/driver-runs with rosterAgentId (omitting adapterId!) + imported skillId + workspaceId
      const wsRes = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
        name: 'Run Enriched WS',
        repoPath: null,
      });
      const wsId = WorkspaceResponseSchema.parse(wsRes.body).workspace.id;
      const runCreated = await m3Api<{ runId: string; sessionId: string; adapterId: string }>(
        handle,
        'POST',
        '/api/driver-runs',
        {
          rosterAgentId: agent.id,
          workspaceId: wsId,
          skillIds: [imported[0]!.id],
          prompt: '[scenario:happy-chat] roster run',
        },
      );
      assert.equal(runCreated.status, 202);
      assert.equal(runCreated.body.adapterId, 'claude-code');
      const runDetail = await waitForRunStatus(
        handle,
        runCreated.body.runId,
        (s) => isTerminal(s),
        60_000,
      );
      assert.equal(runDetail.status, 'completed', runDetail.error ?? '');

      // Verify sandbox system-prompt.md received persona + agent memo + mounted skill
      const sysPromptPath = path.join(
        handle.paths.sessionsDir,
        runCreated.body.sessionId,
        'system-prompt.md',
      );
      const sysPromptText = fs.readFileSync(sysPromptPath, 'utf8');
      assert.match(sysPromptText, /Always respond concisely\./);
      assert.match(sysPromptText, /Remember test hygiene\./);
      assert.match(sysPromptText, /local-scanned/);

      // Unknown rosterAgentId -> 404 ROSTER_AGENT_NOT_FOUND; disabled -> 400 ROSTER_AGENT_DISABLED; unknown skillId -> 400 UNKNOWN_SKILL
      const missingAgentRun = await m3Api<ApiErrorBody>(handle, 'POST', '/api/driver-runs', {
        rosterAgentId: 'agent_nonexistent',
        prompt: 'hi',
      });
      assert.equal(missingAgentRun.status, 404);
      assert.equal(missingAgentRun.body.code, 'ROSTER_AGENT_NOT_FOUND');

      await m3Api(handle, 'PATCH', `/api/roster-agents/${agent.id}`, { enabled: false });
      const disabledAgentRun = await m3Api<ApiErrorBody>(handle, 'POST', '/api/driver-runs', {
        rosterAgentId: agent.id,
        prompt: 'hi',
      });
      assert.equal(disabledAgentRun.status, 400);
      assert.equal(disabledAgentRun.body.code, 'ROSTER_AGENT_DISABLED');

      const unknownSkillRun = await m3Api<ApiErrorBody>(handle, 'POST', '/api/driver-runs', {
        adapterId: 'claude-code',
        skillIds: ['skill_nonexistent'],
        prompt: 'hi',
      });
      assert.equal(unknownSkillRun.status, 400);
      assert.equal(unknownSkillRun.body.code, 'UNKNOWN_SKILL');

      // 409 ROSTER_AGENT_IN_USE when referenced by messages.sender_agent_id FK
      const now = new Date().toISOString();
      handle.store.run(
        `INSERT INTO channels (id, workspace_id, type, title, room_mode, max_auto_turns, auto_turns_remaining, is_paused_for_user, created_at, updated_at)
         VALUES (?, ?, 'group', 'Test Room', 'consensus', 5, 5, 0, ?, ?)`,
        'ch_fk_test',
        wsId,
        now,
        now,
      );
      handle.store.run(
        `INSERT INTO messages (channel_id, sender_type, sender_agent_id, content, created_at)
         VALUES (?, 'agent', ?, 'hello', ?)`,
        'ch_fk_test',
        agent.id,
        now,
      );
      const conflictDel = await m3Api<ApiErrorBody>(
        handle,
        'DELETE',
        `/api/roster-agents/${agent.id}`,
      );
      assert.equal(conflictDel.status, 409);
      assert.equal(conflictDel.body.code, 'ROSTER_AGENT_IN_USE');

      // Clean up FK row, then delete agent succeeds
      handle.store.run('DELETE FROM channels WHERE id = ?', 'ch_fk_test');
      const delAgent = await m3Api<unknown>(handle, 'DELETE', `/api/roster-agents/${agent.id}`);
      assert.equal(delAgent.status, 200);
      assert.deepEqual(DeleteRosterAgentResponseSchema.parse(delAgent.body), {
        id: agent.id,
        deleted: true,
      });

      stopWs();
      const frames = await framesPromise;
      const types = frames.map((f) => f.event_type);
      for (const expected of [
        'presets.initialized',
        'skill.created',
        'skill.updated',
        'skill.imported',
        'skill.deleted',
        'roster_agent.created',
        'roster_agent.updated',
        'roster_agent.memo_updated',
        'roster_agent.deleted',
      ]) {
        assert.ok(
          types.includes(expected),
          `Expected WS frame ${expected}, got ${types.join(', ')}`,
        );
      }
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
