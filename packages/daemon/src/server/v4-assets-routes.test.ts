import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ASSET_TARGET_CLI_IDS,
  AssetsOverviewResponseSchema,
  ContextDeliveryReceiptSchema,
  DriverRunDetailResponseSchema,
  DriverRunReceiptResponseSchema,
  ListScenariosResponseSchema,
  PreviewMcpSyncResponseSchema,
  PromoteSkillResponseSchema,
  ScenarioResponseSchema,
  SkillsMatrixResponseSchema,
  WithdrawSkillTargetsResponseSchema,
} from '@agent-delegate/shared';
import {
  api,
  cleanupDir,
  makeIsolatedEnv,
  rawHttpRequest,
  startM5Daemon,
  waitForRunStatus,
  isTerminal,
} from './m5-test-fixture.js';

type M5Handle = Awaited<ReturnType<typeof startM5Daemon>>;

async function apiMethod<T>(
  handle: M5Handle,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  if (method === 'PUT') {
    const res = await fetch(`${handle.address.baseUrl}${urlPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${handle.daemonToken}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  }
  const res = await rawHttpRequest(handle, {
    method,
    path: urlPath,
    headers: {
      Authorization: `Bearer ${handle.daemonToken}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (res.text ? JSON.parse(res.text) : undefined) as T };
}

describe('M5 Wave 3 REST routes: /api/assets/*, /api/scenarios*, /api/mcp/hub, & /api/driver-runs/:runId/receipt', { timeout: 120_000 }, () => {
  it('enforces auth, exposes unified assets + scenarios CRUD + promote-skill without duplicate GET /api/scenarios, and secures /api/mcp/hub', async () => {
    const iso = makeIsolatedEnv('ad-v4-assets-routes-');
    const handle = await startM5Daemon(iso);
    try {
      // 1. Auth checks: 401 without bearer, 403 on bad Host
      for (const [method, p] of [
        ['GET', '/api/assets/overview'],
        ['GET', '/api/assets/skills/matrix'],
        ['GET', '/api/assets/mcp'],
        ['GET', '/api/assets/memory'],
        ['GET', '/api/assets/backups'],
        ['POST', '/api/scenarios'],
        ['GET', '/api/scenarios/scenario_code_audit_fix'],
        ['GET', '/api/driver-runs/unknown/receipt'],
        ['POST', '/api/mcp/hub'],
      ] as const) {
        const res = await rawHttpRequest(handle, { method, path: p });
        assert.equal(res.status, 401, `${method} ${p} must return 401 without credentials`);
      }

      const badHostHub = await rawHttpRequest(handle, {
        method: 'POST',
        path: '/api/mcp/hub',
        headers: { Host: 'evil.example.com', 'X-Delegate-Run-Token': 'abc' },
        body: '{}',
      });
      assert.equal(badHostHub.status, 403);

      // /api/mcp/hub MUST reject master daemonToken with 401!
      const daemonTokenOnHub = await rawHttpRequest(handle, {
        method: 'POST',
        path: '/api/mcp/hub',
        headers: {
          'X-Delegate-Run-Token': handle.daemonToken,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(daemonTokenOnHub.status, 401);

      // 2. GET /api/scenarios (from m3-routes) + GET /api/scenarios/:id (from v4-assets-routes)
      const listScen = await api<unknown>(handle, 'GET', '/api/scenarios');
      assert.equal(listScen.status, 200);
      const scenariosList = ListScenariosResponseSchema.parse(listScen.body).scenarios;
      assert.ok(scenariosList.length >= 3, 'Builtin scenarios must be seeded');

      const builtinDetail = await api<unknown>(
        handle,
        'GET',
        '/api/scenarios/scenario_code_audit_fix',
      );
      assert.equal(builtinDetail.status, 200);
      assert.equal(ScenarioResponseSchema.parse(builtinDetail.body).scenario.isBuiltin, true);

      // Builtin scenario delete -> 409 CONFLICT
      const deleteBuiltin = await apiMethod<{ code: string }>(
        handle,
        'DELETE',
        '/api/scenarios/scenario_code_audit_fix',
      );
      assert.equal(deleteBuiltin.status, 409);
      assert.equal(deleteBuiltin.body.code, 'CONFLICT');

      // 3. Assets Overview, Skills Matrix, MCP CRUD + secret guard, Memory CRUD + Sync + Backup Rollback
      const overview = await api<unknown>(handle, 'GET', '/api/assets/overview');
      assert.equal(overview.status, 200);
      AssetsOverviewResponseSchema.parse(overview.body);

      const matrix = await api<unknown>(handle, 'GET', '/api/assets/skills/matrix');
      assert.equal(matrix.status, 200);
      assert.ok(SkillsMatrixResponseSchema.parse(matrix.body).rows.length >= 3);

      // Reject plaintext secret in MCP creation
      const badMcp = await api<{ code: string }>(handle, 'POST', '/api/assets/mcp', {
        name: 'bad_srv',
        transport: 'stdio',
        command: 'node',
        args: ['--token', 'sk-ant-api03-secretvalue1234567890'],
      });
      assert.equal(badMcp.status, 400);

      // Create valid MCP server + Memory block
      const createdMcp = await api<{ server: { id: string; name: string } }>(
        handle,
        'POST',
        '/api/assets/mcp',
        {
          name: 'demo_docs',
          transport: 'stdio',
          command: 'node',
          args: ['docs-mcp.mjs'],
          envKeys: ['DEMO_API_KEY'],
          lifecycle: 'stateless',
        },
      );
      assert.equal(createdMcp.status, 201);

      const createdMem = await api<{ block: { id: string; name: string } }>(
        handle,
        'POST',
        '/api/assets/memory',
        {
          name: 'api-standards',
          title: 'API Standards',
          scope: 'global',
          contentMd: '# API Standards\nAlways return Zod-validated JSON.\n',
          priority: 200,
        },
      );
      assert.equal(createdMem.status, 201);

      // Sync memory to claude-code (isolated fake home), then modify externally, sync -> conflict, rollback
      const syncMem = await api<{ results: Array<{ backupId: string | null }>; conflicts: unknown[] }>(
        handle,
        'POST',
        '/api/assets/sync',
        {
          assetKind: 'memory_block',
          blockIds: [createdMem.body.block.id],
          targetClis: ['claude-code'],
        },
      );
      assert.equal(syncMem.status, 200);
      assert.equal(syncMem.body.conflicts.length, 0);
      const backupId = syncMem.body.results[0]?.backupId;
      assert.ok(typeof backupId === 'string' && backupId.length > 0);

      const backupsRes = await api<{ backups: Array<{ backupId: string }> }>(
        handle,
        'GET',
        '/api/assets/backups',
      );
      assert.equal(backupsRes.status, 200);
      assert.ok(backupsRes.body.backups.some((b) => b.backupId === backupId));

      const restoreRes = await api<{ backupId: string; removedIfNew: boolean }>(
        handle,
        'POST',
        `/api/assets/backups/${backupId}/restore`,
      );
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.body.backupId, backupId);
      assert.equal(restoreRes.body.removedIfNew, true);

      // 4. Custom Scenario CRUD + promote-skill
      const createdScen = await api<unknown>(handle, 'POST', '/api/scenarios', {
        name: 'Integration Scenario',
        description: 'End-to-end test scenario',
        defaultRoleId: 'preset_main_planner',
        memoryBlockIds: [createdMem.body.block.id],
        mcpMounts: [
          {
            mcpServerId: createdMcp.body.server.id,
            name: 'demo_docs',
            enabledTools: ['search_docs'],
            allowedToolsMode: 'allowlist',
          },
        ],
      });
      assert.equal(createdScen.status, 201);
      const scen = ScenarioResponseSchema.parse(createdScen.body).scenario;

      const promoted = await api<unknown>(
        handle,
        'POST',
        `/api/scenarios/${scen.id}/promote-skill`,
        {
          roleId: 'preset_backend_executor',
          skillId: 'builtin_skill_code_review',
          alsoAddToScenario: true,
        },
      );
      assert.equal(promoted.status, 200);
      const promotedParsed = PromoteSkillResponseSchema.parse(promoted.body);
      assert.ok(promotedParsed.role.skillIds.includes('builtin_skill_code_review'));
      assert.ok(
        promotedParsed.scenario?.roleSkillGrants.some(
          (g) => g.roleId === 'preset_backend_executor' && g.skillIds.includes('builtin_skill_code_review'),
        ),
      );

      // 5. Run with `pi` adapter: verifies legacy `claudeConfigDir !== null` guard is removed
      //    and `GET /api/driver-runs/:runId` + `GET /api/driver-runs/:runId/receipt` return real receipt!
      const piRun = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
        adapterId: 'pi',
        prompt: '[scenario:happy-tools] run with pi',
      });
      assert.equal(piRun.status, 202);
      const piDetail = await waitForRunStatus(handle, piRun.body.runId, (s) => isTerminal(s), 60_000);
      assert.equal(piDetail.status, 'completed');
      DriverRunDetailResponseSchema.parse(piDetail);
      assert.ok(piDetail.contextReceipt !== undefined && piDetail.contextReceipt !== null);
      ContextDeliveryReceiptSchema.parse(piDetail.contextReceipt);
      assert.equal(piDetail.contextReceipt.claudeConfigDir, null);
      assert.ok(
        piDetail.contextReceipt.memoryBlocks.some((m) => m.blockId === createdMem.body.block.id),
      );

      const receiptRes = await api<unknown>(
        handle,
        'GET',
        `/api/driver-runs/${piRun.body.runId}/receipt`,
      );
      assert.equal(receiptRes.status, 200);
      const parsedReceiptRes = DriverRunReceiptResponseSchema.parse(receiptRes.body);
      assert.equal(parsedReceiptRes.runId, piRun.body.runId);
      assert.ok(parsedReceiptRes.receipt !== null);
      assert.equal(parsedReceiptRes.receipt.adapterId, 'pi');

      // Delete custom scenario + assets
      const delScen = await apiMethod<{ deletedId: string }>(
        handle,
        'DELETE',
        `/api/scenarios/${scen.id}`,
      );
      assert.equal(delScen.status, 200);
      assert.equal(delScen.body.deletedId, scen.id);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('AD-21 & AD-29 HTTP routes: autoSyncSkills on create, POST /api/assets/skills/withdraw, POST /api/assets/mcp/preview, delete MCP cleanup, and POST /api/scenarios/:id/preview', async () => {
    const iso = makeIsolatedEnv('ad-v4-assets-ad21-ad29-');
    const handle = await startM5Daemon(iso);
    try {
      // 1. Enable autoSyncSkills=true across all 6 CLIs, then create a skill -> must sync all 6 targets immediately
      for (const cli of ASSET_TARGET_CLI_IDS) {
        const putRes = await apiMethod<unknown>(handle, 'PUT', '/api/assets/auto-receive', {
          targetCli: cli,
          autoSyncSkills: true,
        });
        assert.equal(putRes.status, 200);
      }

      const createdSkill = await api<{ skill: { id: string; name: string } }>(
        handle,
        'POST',
        '/api/skills',
        {
          name: 'route-auto-skill',
          description: 'Route auto sync test',
          contentMarkdown: '# Route Auto Skill\nBody.\n',
        },
      );
      assert.equal(createdSkill.status, 201);

      const matrixRes = await api<unknown>(handle, 'GET', '/api/assets/skills/matrix');
      assert.equal(matrixRes.status, 200);
      const matrix = SkillsMatrixResponseSchema.parse(matrixRes.body);
      const skillRow = matrix.rows.find((r) => r.skillId === createdSkill.body.skill.id)!;
      assert.equal(skillRow.cells.length, 6);
      assert.ok(skillRow.cells.every((c) => c.status === 'synced'));

      // Withdraw across all 6 CLIs -> central skill remains readable!
      const withdrawRes = await api<unknown>(handle, 'POST', '/api/assets/skills/withdraw', {
        skillIds: [createdSkill.body.skill.id],
        targetClis: [...ASSET_TARGET_CLI_IDS],
      });
      assert.equal(withdrawRes.status, 200);
      const parsedWithdraw = WithdrawSkillTargetsResponseSchema.parse(withdrawRes.body);
      assert.equal(parsedWithdraw.centralIntact, true);
      assert.equal(parsedWithdraw.results.length, 6);

      const skillDetailAfter = await api<unknown>(
        handle,
        'GET',
        `/api/skills/${createdSkill.body.skill.id}`,
      );
      assert.equal(skillDetailAfter.status, 200);

      // 2. MCP preview -> sync -> delete auto-withdraw
      const createdMcp = await api<{ server: { id: string; name: string } }>(
        handle,
        'POST',
        '/api/assets/mcp',
        {
          name: 'route_preview_srv',
          transport: 'stdio',
          command: 'node',
          args: ['srv.mjs'],
        },
      );
      assert.equal(createdMcp.status, 201);

      const previewRes = await api<unknown>(handle, 'POST', '/api/assets/mcp/preview', {
        serverIds: [createdMcp.body.server.id],
        targetClis: ['claude-code', 'codex'],
      });
      assert.equal(previewRes.status, 200);
      const parsedPreview = PreviewMcpSyncResponseSchema.parse(previewRes.body);
      assert.equal(parsedPreview.hasAnyChanges, true);
      assert.equal(fs.existsSync(path.join(iso.home, '.claude.json')), false);

      const syncMcpRes = await api<unknown>(handle, 'POST', '/api/assets/mcp/sync', {
        serverIds: [createdMcp.body.server.id],
        targetClis: ['claude-code', 'codex'],
      });
      assert.equal(syncMcpRes.status, 200);
      assert.match(fs.readFileSync(path.join(iso.home, '.claude.json'), 'utf8'), /route_preview_srv/);

      // 3. Scenario Pi preview warning
      const createdScen = await api<unknown>(handle, 'POST', '/api/scenarios', {
        name: 'Pi Preview Route Scenario',
        mcpMounts: [
          {
            mcpServerId: createdMcp.body.server.id,
            name: 'route_preview_srv',
            enabledTools: [],
          },
        ],
      });
      assert.equal(createdScen.status, 201);
      const scen = ScenarioResponseSchema.parse(createdScen.body).scenario;

      const piPreview = await api<{
        adapterId: string;
        mcpSupported: boolean;
        warnings: string[];
      }>(handle, 'POST', `/api/scenarios/${scen.id}/preview`, { adapterId: 'pi' });
      assert.equal(piPreview.status, 200);
      assert.equal(piPreview.body.adapterId, 'pi');
      assert.equal(piPreview.body.mcpSupported, false);
      assert.equal(piPreview.body.warnings.length, 1);

      // Delete MCP server -> auto-withdraws from .claude.json
      const delMcp = await apiMethod<{ deletedId: string }>(
        handle,
        'DELETE',
        `/api/assets/mcp/${createdMcp.body.server.id}`,
      );
      assert.equal(delMcp.status, 200);
      assert.equal(
        fs.readFileSync(path.join(iso.home, '.claude.json'), 'utf8').includes('route_preview_srv'),
        false,
      );
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
