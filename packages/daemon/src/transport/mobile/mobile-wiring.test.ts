// M5 ⑦ 端到端接线验证：真实 daemon + 真实 service 起移动端 listener。
// 配对码只在 stderr 输出（不写日志文件、不进任何 API），所以这里临时接管 stderr 读取它。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RuntimeStatusResponseSchema } from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import { cleanupDir, createTempGitRepo, m3Api, makeIsolatedEnv } from '@agent-delegate/test-kit';

function httpsJson(
  origin: string,
  options: { method: string; path: string; headers?: Record<string, string>; body?: unknown },
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const url = new URL(options.path, origin);
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: options.method,
        headers: {
          ...(payload !== undefined
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
          ...(options.headers ?? {}),
        },
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown>;
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            json = {};
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('M5 ⑦ 移动端接线（真实 daemon）', { timeout: 180_000 }, () => {
  it('AGENT_DELEGATE_MOBILE=1 → 独立 HTTPS listener：配对一次性、待办可读、主 token 不被接受', async () => {
    const iso = makeIsolatedEnv('ad-m5-mobile-');
    const env: NodeJS.ProcessEnv = {
      ...iso.env,
      AGENT_DELEGATE_MOBILE: '1',
      AGENT_DELEGATE_MOBILE_HOST: '127.0.0.1',
    };

    const captured: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      captured.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;

    let bundle: M5RuntimeBundle | undefined;
    let handle: Awaited<ReturnType<typeof startDaemonRuntime>> | undefined;
    try {
      handle = await startDaemonRuntime({
        stateDir: path.join(iso.tmp, 'state'),
        host: '127.0.0.1',
        port: 0,
        env,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({ env, userHomeDir: iso.home })(ctx);
          bundle = configured.bundle;
          return configured;
        },
      });
      assert.ok(bundle !== undefined);
      await bundle.presets.whenIdle();
      const repoDir = createTempGitRepo(iso.tmp, 'm5-mobile-repo', 'main');
      await m3Api<unknown>(handle, 'POST', '/api/workspaces', { name: 'M5 WS', repoPath: repoDir });

      const mobileLines = captured
        .join('')
        .split('\n')
        .filter((l) => l.startsWith('[mobile]'));
      const originLine = mobileLines.find((l) => l.includes('https://'));
      const codeLine = mobileLines.find((l) => l.includes('配对码'));
      const fingerprintLine = mobileLines.find((l) => l.includes('指纹'));
      assert.ok(originLine !== undefined, `移动端未启动：${captured.join('')}`);
      assert.ok(codeLine !== undefined && fingerprintLine !== undefined);

      const origin = /https:\/\/[^\s]+/.exec(originLine)![0];
      const code = /配对码：([0-9A-Z]+)/.exec(codeLine)![1]!;
      assert.equal(code.length, 8);
      assert.notEqual(new URL(origin).port, String(handle.address.port), '必须是独立 listener');

      // BUG-04: mobile-gateway.json persisted in stateDir & exposed via authenticated /api/runtime/status
      const mobileStatePath = path.join(iso.tmp, 'state', 'mobile-gateway.json');
      assert.equal(fs.existsSync(mobileStatePath), true, 'mobile-gateway.json must be written');
      const mobileFile = JSON.parse(fs.readFileSync(mobileStatePath, 'utf8')) as {
        enabled: boolean;
        origin: string;
        url: string;
        pairingCode: string;
        fingerprintSha256: string;
      };
      assert.equal(mobileFile.enabled, true);
      assert.equal(mobileFile.pairingCode, code);
      assert.equal(mobileFile.url, `${origin}/m`);

      const runtimeStatus = RuntimeStatusResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', '/api/runtime/status')).body,
      );
      assert.equal(runtimeStatus.mobileGateway?.enabled, true);
      assert.equal(runtimeStatus.mobileGateway?.pairingCode, code);
      assert.equal(runtimeStatus.mobileGateway?.url, `${origin}/m`);

      // UX-02: GET / redirects 302 to /m
      const rootRes = await httpsJson(origin, { method: 'GET', path: '/' });
      assert.equal(rootRes.status, 302);

      // 未配对 → 401
      const anon = await httpsJson(origin, { method: 'GET', path: '/m/api/pending' });
      assert.equal(anon.status, 401);

      // 主 daemon token 不被接受
      const master = await httpsJson(origin, {
        method: 'GET',
        path: '/m/api/pending',
        headers: { authorization: `Bearer ${handle.daemonToken}` },
      });
      assert.equal(master.status, 401);

      // 配对 → token；同一配对码第二次 → 401
      const paired = await httpsJson(origin, {
        method: 'POST',
        path: '/m/pair',
        headers: { 'x-mobile-client': '1' },
        body: { code },
      });
      assert.equal(paired.status, 200, paired.text);
      const token = paired.json['token'] as string;
      assert.ok(token.length >= 32);

      const reuse = await httpsJson(origin, {
        method: 'POST',
        path: '/m/pair',
        headers: { 'x-mobile-client': '1' },
        body: { code },
      });
      assert.equal(reuse.status, 401, '配对码必须一次性');

      const pending = await httpsJson(origin, {
        method: 'GET',
        path: '/m/api/pending',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(pending.status, 200, pending.text);
      assert.deepEqual(pending.json['permissions'], []);
      assert.deepEqual(pending.json['plans'], []);
      assert.deepEqual(pending.json['counts'], { working: 0, done: 0, needsYou: 0 });
      assert.deepEqual(pending.json['highRiskAssets'], []);

      // 未知权限请求 → 409（service 真实返回 not_found → 不编造成功）
      const unknown = await httpsJson(origin, {
        method: 'POST',
        path: '/m/api/permissions/perm_missing/resolve',
        headers: { authorization: `Bearer ${token}`, 'x-mobile-client': '1' },
        body: { decision: 'deny' },
      });
      assert.equal(unknown.status, 409);
      assert.equal(unknown.json['error'], 'PERMISSION_NOT_FOUND');

      // 真实高危权限 + 计划：脱敏入 highRiskAssets、allow_once 被拒 400、veto 双向清理
      const ws = handle.store.repos.workspaces.list()[0]!;
      const agents = handle.store.repos.rosterAgents.list();
      const planner = agents.find((a) => a.canDelegate) ?? agents[0]!;
      const ch = handle.store.repos.channels.create({
        id: 'ch_mobile_fuse',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Mobile Triage',
      });
      const plan = handle.store.repos.executionPlans.create({
        id: 'plan_mobile_fuse',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: planner.id,
        title: 'CI diff change',
        summary: 'Update workflow',
        status: 'awaiting_approval',
      });
      handle.store.repos.permissionRequests.create({
        id: 'perm_mobile_fuse',
        runId: `fuse_${plan.id}`,
        sessionId: `fuse_${plan.id}`,
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: planner.id,
        adapterId: planner.adapterId,
        toolName: 'high_risk_diff_fuse',
        category: 'other',
        description: '[abcdef123456] High-risk diff fuse: ci_workflow:.github/workflows/ci.yml',
        targetPaths: ['.github/workflows/ci.yml'],
        command: null,
        status: 'pending',
        createdAt: new Date().toISOString(),
      });

      const pendingWithFuse = await httpsJson(origin, {
        method: 'GET',
        path: '/m/api/pending',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(pendingWithFuse.status, 200);
      assert.deepEqual(pendingWithFuse.json['permissions'], []);
      assert.equal((pendingWithFuse.json['plans'] as unknown[]).length, 1);
      assert.equal((pendingWithFuse.json['highRiskAssets'] as unknown[]).length, 1);
      assert.deepEqual(pendingWithFuse.json['counts'], { working: 0, done: 0, needsYou: 2 });
      for (const leak of ['unifiedDiff', 'diff', 'content', 'fileContent', 'stdout']) {
        assert.equal(pendingWithFuse.text.includes(leak), false, `leak ${leak}`);
      }

      const fuseAllow = await httpsJson(origin, {
        method: 'POST',
        path: '/m/api/permissions/perm_mobile_fuse/resolve',
        headers: { authorization: `Bearer ${token}`, 'x-mobile-client': '1' },
        body: { decision: 'allow_once' },
      });
      assert.equal(fuseAllow.status, 400);
      assert.equal(fuseAllow.json['error'], 'DECISION_NOT_ALLOWED');

      const vetoRes = await httpsJson(origin, {
        method: 'POST',
        path: '/m/api/high-risk/perm_mobile_fuse/veto',
        headers: { authorization: `Bearer ${token}`, 'x-mobile-client': '1' },
        body: { reason: 'mobile veto' },
      });
      assert.equal(vetoRes.status, 200, vetoRes.text);
      assert.equal(handle.store.repos.executionPlans.findById(plan.id)?.status, 'cancelled');
      assert.equal(bundle.runs.listPermissions({ status: 'pending' }).length, 0);

      // UX-07: counts.working reflects running plans/subtasks even without live driver process
      const runningPlan = handle.store.repos.executionPlans.create({
        id: 'plan_mobile_running',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: planner.id,
        title: 'Running plan',
        summary: 'Working task',
        status: 'running',
      });
      handle.store.repos.subtasks.create({
        id: 'sub_mobile_running',
        planId: runningPlan.id,
        title: 'Running subtask',
        prompt: 'Work',
        dependsOn: [],
        assigneeRosterId: planner.id,
        allowPaths: ['src/**'],
        status: 'running',
      });
      const pendingWhileWorking = await httpsJson(origin, {
        method: 'GET',
        path: '/m/api/pending',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(pendingWhileWorking.status, 200);
      assert.equal((pendingWhileWorking.json['counts'] as { working: number }).working >= 1, true);
    } finally {
      process.stderr.write = originalWrite;
      if (handle !== undefined) await handle.shutdown();
      assert.equal(
        fs.existsSync(path.join(iso.tmp, 'state', 'mobile-gateway.json')),
        false,
        'mobile-gateway.json must be removed on shutdown',
      );
      await cleanupDir(iso.tmp);
    }
  });
});
