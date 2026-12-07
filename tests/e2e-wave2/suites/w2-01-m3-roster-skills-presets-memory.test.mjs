import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { FAKE_BINS, startWave2Daemon, waitUntil } from '../harness/wave2-client.mjs';

describe('Wave 2 M3: Doctor, Presets, Workspaces, Two-Level Memory, Roster & Skills E2E', () => {
  it('verifies doctor, presets, room templates, git/repo-less workspaces, two-level memory sync, skill scan/import + symlink rejection, roster CRUD, and sandbox mount', async () => {
    const d = await startWave2Daemon({ label: 'm3', seedAuth: true });
    let wsCollector = null;

    try {
      wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });

      // 1. Doctor & Quota Scan (strictly against fake CLIs, never real CLIs)
      const docRes = await d.api('GET', '/api/doctor');
      assert.equal(docRes.status, 200);
      assert.equal(docRes.json.git.installed, true);
      assert.equal(docRes.json.adapters.length, 4);
      const expectedFakePathByAdapter = {
        'claude-code': FAKE_BINS.claude,
        codex: FAKE_BINS.codex,
        opencode: FAKE_BINS.opencode,
        pi: FAKE_BINS.pi,
      };
      for (const adapter of docRes.json.adapters) {
        assert.equal(adapter.installed, true, `Expected ${adapter.adapterId} installed`);
        assert.equal(adapter.authStatus, 'authenticated', `Expected ${adapter.adapterId} authenticated`);
        assert.equal(
          fs.realpathSync(adapter.executablePath),
          fs.realpathSync(expectedFakePathByAdapter[adapter.adapterId]),
          `Adapter ${adapter.adapterId} must resolve to fake CLI`,
        );
      }

      const scanDocRes = await d.api('POST', '/api/doctor/scan', { includeQuota: true });
      assert.equal(scanDocRes.status, 200);
      const codexEntry = scanDocRes.json.adapters.find((a) => a.adapterId === 'codex');
      assert.ok(codexEntry?.quota, 'Expected codex quota populated on includeQuota=true');
      assert.equal(codexEntry.quota.adapterId, 'codex');
      assert.equal(typeof codexEntry.quota.primary?.usedPercent, 'number');

      // 2. Room templates & Presets init (preserving user edits)
      const tplRes = await d.api('GET', '/api/room-templates');
      assert.equal(tplRes.status, 200);
      assert.equal(tplRes.json.templates.length, 3);
      assert.deepEqual(
        tplRes.json.templates.map((t) => t.id),
        ['tpl_tech_proposal_review', 'tpl_red_blue_debate', 'tpl_free_roundtable'],
      );

      const initRes = await d.api('POST', '/api/presets/init', {});
      assert.equal(initRes.status, 200);
      assert.ok(initRes.json.skills.length >= 3);
      assert.equal(initRes.json.agents.length, 7);
      assert.equal(initRes.json.roomTemplates.length, 3);
      await wsCollector.waitForEvent((ev) => ev.event_type === 'presets.initialized');

      const patchPreset = await d.api('PATCH', '/api/roster-agents/preset_main_planner', {
        displayName: 'Wave2 Custom Planner',
      });
      assert.equal(patchPreset.status, 200);
      const reInitRes = await d.api('POST', '/api/presets/init', {});
      assert.equal(reInitRes.status, 200);
      assert.equal(
        reInitRes.json.agents.find((a) => a.id === 'preset_main_planner')?.displayName,
        'Wave2 Custom Planner',
      );

      // 3. Git-bound & repo-less Workspace CRUD + Two-level Memory sync
      const repo = d.createGitRepo({ label: 'm3-ws' });
      const gitWsRes = await d.api('POST', '/api/workspaces', {
        name: 'M3 Git Workspace',
        repoPath: repo.repoDir,
      });
      assert.equal(gitWsRes.status, 201);
      const gitWs = gitWsRes.json.workspace;
      assert.equal(gitWs.defaultBranch, 'main');
      assert.equal(gitWs.repoPath, fs.realpathSync(repo.repoDir));

      const repoLessRes = await d.api('POST', '/api/workspaces', {
        name: 'M3 RepoLess Space',
        repoPath: null,
      });
      assert.equal(repoLessRes.status, 201);
      const repoLessWs = repoLessRes.json.workspace;
      assert.equal(repoLessWs.repoPath, null);
      assert.equal(repoLessWs.defaultBranch, null);

      const listWsRes = await d.api('GET', '/api/workspaces');
      assert.equal(listWsRes.status, 200);
      assert.equal(listWsRes.json.workspaces.length, 2);

      const getWsRes = await d.api('GET', `/api/workspaces/${gitWs.id}`);
      assert.equal(getWsRes.status, 200);
      assert.equal(getWsRes.json.workspace.id, gitWs.id);

      const patchWsRes = await d.api('PATCH', `/api/workspaces/${repoLessWs.id}`, {
        name: 'M3 RepoLess Renamed',
        defaultTrustMode: 'strict',
      });
      assert.equal(patchWsRes.status, 200);
      assert.equal(patchWsRes.json.workspace.name, 'M3 RepoLess Renamed');
      assert.equal(patchWsRes.json.workspace.defaultTrustMode, 'strict');

      const syncRepoLessErr = await d.api('POST', `/api/workspaces/${repoLessWs.id}/memory/sync`, {
        direction: 'from_repo',
      });
      assert.equal(syncRepoLessErr.status, 400);
      assert.equal(syncRepoLessErr.json.code, 'NOT_GIT_BOUND');

      const delRepoLessRes = await d.api('DELETE', `/api/workspaces/${repoLessWs.id}`);
      assert.equal(delRepoLessRes.status, 200);
      assert.deepEqual(delRepoLessRes.json, { id: repoLessWs.id, deleted: true });

      const putMemRes = await d.api('PUT', `/api/workspaces/${gitWs.id}/memory`, {
        contentMarkdown: '# Workspace Memory\nAlways use strict layering.\n',
      });
      assert.equal(putMemRes.status, 200);

      const syncToRes = await d.api('POST', `/api/workspaces/${gitWs.id}/memory/sync`, {
        direction: 'to_repo',
        repoDocPath: 'AGENTS.md',
        linkPath: true,
      });
      assert.equal(syncToRes.status, 200);
      assert.equal(syncToRes.json.direction, 'to_repo');
      assert.ok(syncToRes.json.workspace.linkedRepoDocPaths.includes('AGENTS.md'));
      assert.equal(
        repo.readFile('AGENTS.md'),
        '# Workspace Memory\nAlways use strict layering.\n',
      );

      repo.writeFile('AGENTS.md', '# Updated From Repo\nVerify sandbox memory mount.\n');
      const syncFromRes = await d.api('POST', `/api/workspaces/${gitWs.id}/memory/sync`, {
        direction: 'from_repo',
      });
      assert.equal(syncFromRes.status, 200);
      assert.equal(
        syncFromRes.json.memory.contentMarkdown,
        '# Updated From Repo\nVerify sandbox memory mount.\n',
      );

      // 4. Skill CRUD + scan + import (with symlink escape rejection)
      const createSkillRes = await d.api('POST', '/api/skills', {
        name: 'wave2-temp-skill',
        description: 'Temp skill for CRUD',
        contentMarkdown: '# Temp Skill\nStep 1.\n',
        templates: [{ relativePath: 'references/checklist.md', content: '- [ ] Check\n' }],
      });
      assert.equal(createSkillRes.status, 201);
      const tempSkill = createSkillRes.json.skill;
      assert.deepEqual(tempSkill.templateFiles, ['references/checklist.md']);

      const patchSkillRes = await d.api('PATCH', `/api/skills/${tempSkill.id}`, {
        description: 'Updated temp skill',
      });
      assert.equal(patchSkillRes.status, 200);
      assert.equal(patchSkillRes.json.skill.description, 'Updated temp skill');

      const validLocalSkillDir = path.join(d.fakeHome, '.claude', 'skills', 'wave2-imported');
      fs.mkdirSync(path.join(validLocalSkillDir, 'templates'), { recursive: true });
      fs.writeFileSync(
        path.join(validLocalSkillDir, 'SKILL.md'),
        '---\nname: wave2-imported\ndescription: Imported wave2 skill\n---\n# Imported Wave2\nFollow this rule.\n',
        'utf8',
      );
      fs.writeFileSync(path.join(validLocalSkillDir, 'templates', 'note.txt'), 'template-content\n', 'utf8');

      const escapeSkillDir = path.join(d.fakeHome, '.claude', 'skills', 'wave2-escape');
      fs.mkdirSync(escapeSkillDir, { recursive: true });
      fs.writeFileSync(
        path.join(escapeSkillDir, 'SKILL.md'),
        '---\nname: wave2-escape\ndescription: Escaping skill\n---\n# Escape\n',
        'utf8',
      );
      const outsideSecretDir = path.join(d.isolatedTmp, 'outside-secret-dir');
      fs.mkdirSync(outsideSecretDir, { recursive: true });
      const outsideSecret = path.join(outsideSecretDir, 'outside-secret.txt');
      fs.writeFileSync(outsideSecret, 'TOP_SECRET_DO_NOT_IMPORT', 'utf8');
      try {
        fs.symlinkSync(outsideSecret, path.join(escapeSkillDir, 'leak.txt'));
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
          fs.symlinkSync(outsideSecretDir, path.join(escapeSkillDir, 'leak-dir'), 'junction');
        } else {
          throw err;
        }
      }

      const scanSkillsRes = await d.api('POST', '/api/skills/scan', {});
      assert.equal(scanSkillsRes.status, 200);
      const validCand = scanSkillsRes.json.candidates.find((c) => c.name === 'wave2-imported');
      const escapeCand = scanSkillsRes.json.candidates.find((c) => c.name === 'wave2-escape');
      assert.ok(validCand && validCand.valid === true, 'Expected valid local skill candidate');
      assert.ok(escapeCand && escapeCand.valid === false, 'Expected symlink-escape candidate flagged invalid');

      const escapeImportRes = await d.api('POST', '/api/skills/import', {
        items: [{ sourcePath: escapeCand.sourceDir }],
      });
      assert.equal(escapeImportRes.status, 400);
      assert.equal(escapeImportRes.json.code, 'SKILL_PATH_ESCAPE');

      const validImportRes = await d.api('POST', '/api/skills/import', {
        items: [{ sourcePath: validCand.sourceDir }],
      });
      assert.equal(validImportRes.status, 200);
      assert.equal(validImportRes.json.imported.length, 1);
      const importedSkill = validImportRes.json.imported[0];
      assert.equal(importedSkill.source, 'imported');
      assert.equal(importedSkill.name, 'wave2-imported');

      // 5. RosterAgent CRUD + Memo + Skill pruning + DriverRun sandbox mount check
      const createAgentRes = await d.api('POST', '/api/roster-agents', {
        displayName: 'Wave2 Verifier',
        specialtySummary: 'End-to-end verification',
        adapterId: 'claude-code',
        personaPrompt: 'Senior Wave2 Verifier.',
        skillIds: [tempSkill.id, importedSkill.id],
        defaultTrustMode: 'sandbox_smart',
        enabled: true,
      });
      assert.equal(createAgentRes.status, 201);
      const agent = createAgentRes.json.agent;

      const delTempSkillRes = await d.api('DELETE', `/api/skills/${tempSkill.id}`);
      assert.equal(delTempSkillRes.status, 200);

      const getAgentAfterDel = await d.api('GET', `/api/roster-agents/${agent.id}`);
      assert.equal(getAgentAfterDel.status, 200);
      assert.deepEqual(getAgentAfterDel.json.agent.skillIds, [importedSkill.id]);

      const putMemoRes = await d.api('PUT', `/api/roster-agents/${agent.id}/memo`, {
        contentMarkdown: '## Agent Memo\nPrefer minimal verified diffs.\n',
      });
      assert.equal(putMemoRes.status, 200);
      const getMemoRes = await d.api('GET', `/api/roster-agents/${agent.id}/memo`);
      assert.equal(getMemoRes.status, 200);
      assert.match(getMemoRes.json.memo.contentMarkdown, /Prefer minimal verified diffs\./);

      // 6. Wire POST /api/driver-runs with rosterAgentId + workspaceId and inspect sandbox mount
      const runRes = await d.api('POST', '/api/driver-runs', {
        rosterAgentId: agent.id,
        workspaceId: gitWs.id,
        prompt: '[scenario:happy-chat] verify m3 mount',
      });
      assert.equal(runRes.status, 202);
      const { runId, sessionId, adapterId } = runRes.json;
      assert.equal(adapterId, 'claude-code');

      const completedRun = await d.waitUntil(async () => {
        const res = await d.api('GET', `/api/driver-runs/${encodeURIComponent(runId)}`);
        assert.equal(res.status, 200);
        if (['completed', 'failed', 'aborted', 'timed_out', 'stopped'].includes(res.json.status)) {
          return res.json;
        }
        return null;
      }, { message: 'M3 driver run completion' });
      assert.equal(completedRun.status, 'completed', completedRun.error ?? '');

      const sandboxDir = path.join(d.stateDir, 'sandboxes', sessionId);
      const sysPromptPath = path.join(sandboxDir, 'system-prompt.md');
      assert.equal(fs.existsSync(sysPromptPath), true, 'Expected <sandbox>/system-prompt.md');
      const sysPromptContent = fs.readFileSync(sysPromptPath, 'utf8');
      assert.match(sysPromptContent, /Senior Wave2 Verifier\./);
      assert.match(sysPromptContent, /Verify sandbox memory mount\./);
      assert.match(sysPromptContent, /Prefer minimal verified diffs\./);
      assert.match(sysPromptContent, /wave2-imported/);

      const mountedSkillMd = path.join(sandboxDir, 'skills', 'wave2-imported', 'SKILL.md');
      const mountedTemplate = path.join(sandboxDir, 'skills', 'wave2-imported', 'templates', 'note.txt');
      assert.equal(fs.existsSync(mountedSkillMd), true, 'Expected <sandbox>/skills/wave2-imported/SKILL.md');
      assert.equal(fs.existsSync(mountedTemplate), true, 'Expected mounted skill template file');

      // Delete disposable agent to verify DELETE /api/roster-agents/:id
      const delAgentRes = await d.api('DELETE', `/api/roster-agents/${agent.id}`);
      assert.equal(delAgentRes.status, 200);
      assert.deepEqual(delAgentRes.json, { id: agent.id, deleted: true });

      await wsCollector.waitForEvent((ev) => ev.event_type === 'roster_agent.deleted');
      const eventTypes = new Set(wsCollector.events.map((e) => e.event_type));
      for (const expected of [
        'presets.initialized',
        'workspace.created',
        'workspace.memory_updated',
        'workspace.deleted',
        'skill.created',
        'skill.updated',
        'skill.imported',
        'skill.deleted',
        'roster_agent.created',
        'roster_agent.memo_updated',
        'roster_agent.deleted',
      ]) {
        assert.ok(eventTypes.has(expected), `Expected WS event ${expected}`);
      }
    } finally {
      if (wsCollector) {
        await wsCollector.close();
      }
      await d.dispose();
    }
  });
});
