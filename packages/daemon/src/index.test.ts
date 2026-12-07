import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ApproveToolInputSchema,
  ApproveToolOutputSchema,
  DelegateSubtaskInputSchema,
  DelegateSubtaskOutputSchema,
  InspectSubtaskInputSchema,
  InspectSubtaskOutputSchema,
  ListRosterAgentsInputSchema,
  ListRosterAgentsOutputSchema,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
  PLANNER_MCP_TOOLS,
  ProposePlanInputSchema,
  ProposePlanOutputSchema,
  ReviewSubtaskInputSchema,
  ReviewSubtaskOutputSchema,
  SubmitFinalDeliveryInputSchema,
  SubmitFinalDeliveryOutputSchema,
  UpdatePlanDagInputSchema,
  UpdatePlanDagOutputSchema,
} from '@agent-delegate/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { createHealthSnapshot, createListeningBanner, DAEMON_VERSION } from './index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');

const LEGACY_V1_ROOT_FILES = [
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
] as const;

const REMOVED_PROCESS_FILES = [
  'docs/handoff/teamwork-state.tar.gz',
  'scripts/restore-teamwork-state.sh',
  'HANDOFF.md',
  'PROJECT.md',
  'TEST_INFRA.md',
  'TEST_READY.md',
] as const;

const READ_ONLY_SPEC_HASHES: Readonly<Record<string, string>> = {
  'GLOSSARY.md': '2cd3369a64241978a98a7cfa07854e790e702a74',
  'docs/adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md':
    '99d228e42d499e44a03e5e32ca4476aaf0179df5',
  'docs/adr/0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md':
    '5e981f0d42ecd73506af1a6ead0d43ba316834a9',
  'docs/adr/0003-bidirectional-cli-drivers-and-external-sandbox-injection.md':
    '7038fef4ba951481468e2643ce1750553b2a24b0',
  'docs/adr/0004-two-tier-git-worktrees-with-planner-integration-branch.md':
    '6fb084d0b3324474ca396d3af8eb3792f8387932',
  'docs/adr/0005-tiered-group-routing-and-delta-session-envelopes.md':
    '1cbe2ca7b9521e07df48bc4bb2c38caf7b7eb8ff',
  'docs/adr/0006-zero-native-workbench-and-runtime-refinements.md':
    'e4d89dd0cded06a641f2e77709547417774cdd44',
  '.gitattributes': '6313b56c57848efce05faa7aa7e901ccfc2886ea',
};

const FORBIDDEN_PACKAGES = [
  'better-sqlite3',
  'prisma',
  '@prisma/client',
  'node-pty',
  'sqlite3',
  'bufferutil',
  'utf-8-validate',
  'hono',
  '@hono/node-server',
] as const;

function walkRealTree(
  rootDir: string,
  onEntry: (fullPath: string, name: string, isDir: boolean) => void,
): void {
  const visitedRealDirs = new Set<string>();

  function visit(dir: string): void {
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visitedRealDirs.has(realDir)) {
      return;
    }
    visitedRealDirs.add(realDir);

    const entries = fs.readdirSync(realDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(realDir, entry.name);
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(fullPath).isDirectory();
        } catch {
          continue;
        }
      }
      onEntry(fullPath, entry.name, isDir);
      if (isDir) {
        visit(fullPath);
      }
    }
  }

  if (fs.existsSync(rootDir)) {
    visit(rootDir);
  }
}

describe('M1 Workspace & ADR 0001 Compliance Suite', () => {
  it('validates daemon scaffold helpers with @agent-delegate/shared schemas', () => {
    const health = createHealthSnapshot({
      pid: process.pid,
      uptimeMs: 125.5,
      sqliteWal: true,
      supervisorBackend: 'subreaper',
      latestSeqId: 0,
    });
    assert.equal(health.ok, true);
    assert.equal(health.version, DAEMON_VERSION);

    const banner = createListeningBanner({
      host: '127.0.0.1',
      port: 41234,
      pid: process.pid,
      stateDir: '/tmp/agent-delegate-state',
    });
    assert.equal(banner.status, 'listening');
    assert.equal(banner.port, 41234);
  });

  it('F1: removes all 10 legacy v1 Python and installer files from repository root', () => {
    for (const relPath of LEGACY_V1_ROOT_FILES) {
      const absPath = path.join(REPO_ROOT, relPath);
      assert.equal(
        fs.existsSync(absPath),
        false,
        `Legacy v1 file must not exist on disk: ${relPath}`,
      );
    }
  });

  it('F1: preserves read-only ADR/GLOSSARY/.gitattributes hashes, aligns SPEC.md, removes process files, and verifies tag v1.0.0 when available', () => {
    for (const [relPath, expectedHash] of Object.entries(READ_ONLY_SPEC_HASHES)) {
      const absPath = path.join(REPO_ROOT, relPath);
      assert.equal(fs.existsSync(absPath), true, `Missing required spec/ADR file: ${relPath}`);
      const actualHash = execFileSync('git', ['hash-object', relPath], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      }).trim();
      assert.equal(
        actualHash,
        expectedHash,
        `Read-only file ${relPath} was modified (expected ${expectedHash}, got ${actualHash})`,
      );
    }

    const specPath = path.join(REPO_ROOT, 'SPEC.md');
    assert.equal(fs.existsSync(specPath), true, 'Missing required SPEC.md');
    const specText = fs.readFileSync(specPath, 'utf8');
    assert.ok(specText.trim().length > 0, 'SPEC.md must not be empty');
    for (const legacyToken of [
      'Fastify',
      'Hono',
      'Vite',
      'Tailwind CSS',
      'shadcn/ui',
    ]) {
      assert.equal(
        specText.includes(legacyToken),
        false,
        `SPEC.md must not contain legacy wording "${legacyToken}"`,
      );
    }

    const diffOut = execFileSync(
      'git',
      [
        'diff',
        '--',
        '.gitattributes',
        'docs/adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md',
        'docs/adr/0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md',
        'docs/adr/0003-bidirectional-cli-drivers-and-external-sandbox-injection.md',
        'docs/adr/0004-two-tier-git-worktrees-with-planner-integration-branch.md',
        'docs/adr/0005-tiered-group-routing-and-delta-session-envelopes.md',
        'docs/adr/0006-zero-native-workbench-and-runtime-refinements.md',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(diffOut, '');

    let tagCommit: string | null = null;
    try {
      tagCommit = execFileSync('git', ['rev-parse', '--verify', '--quiet', 'refs/tags/v1.0.0'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      }).trim();
    } catch {
      tagCommit = null;
    }
    if (tagCommit !== null && tagCommit.length > 0) {
      assert.match(tagCommit, /^[0-9a-f]{40}$/);
    } else {
      const isShallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      }).trim();
      const tagList = execFileSync('git', ['tag', '-l'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      }).trim();
      assert.ok(
        isShallow === 'true' || tagList === '',
        'Missing refs/tags/v1.0.0 in a non-shallow tagged repository',
      );
    }
  });

  it('F1: enforces .gitignore, removed process files, .agents/environment.json, and .github/workflows/ci.yml hygiene', () => {
    for (const relPath of REMOVED_PROCESS_FILES) {
      const absPath = path.join(REPO_ROOT, relPath);
      assert.equal(
        fs.existsSync(absPath),
        false,
        `Process file must not exist on disk: ${relPath}`,
      );
    }

    // .agents/teamwork/ and .nyc_output/ MUST be ignored
    const teamworkIgnored = execFileSync(
      'git',
      ['check-ignore', '.agents/teamwork/ORIGINAL_REQUEST.md'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    ).trim();
    assert.equal(teamworkIgnored, '.agents/teamwork/ORIGINAL_REQUEST.md');

    const nycIgnored = execFileSync('git', ['check-ignore', '.nyc_output/probe.json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    assert.equal(nycIgnored, '.nyc_output/probe.json');

    // .agents/environment.json and E2E scripts MUST NOT be ignored
    for (const nonIgnoredPath of ['.agents/environment.json', 'tests/e2e/run-e2e.mjs']) {
      assert.throws(
        () => {
          execFileSync('git', ['check-ignore', '-q', nonIgnoredPath], { cwd: REPO_ROOT });
        },
        `Path ${nonIgnoredPath} must NOT be ignored by .gitignore`,
      );
    }

    const envJsonRaw = fs.readFileSync(path.join(REPO_ROOT, '.agents/environment.json'), 'utf8');
    const ciYmlRaw = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');

    assert.match(envJsonRaw, /pnpm/);
    assert.match(ciYmlRaw, /pnpm/);

    for (const legacyRef of [
      'install.sh',
      'install.ps1',
      'delegate.py',
      'smoke_test.py',
      'test_pi.py',
    ]) {
      assert.equal(
        envJsonRaw.includes(legacyRef),
        false,
        `.agents/environment.json must not reference ${legacyRef}`,
      );
      assert.equal(
        ciYmlRaw.includes(legacyRef),
        false,
        `.github/workflows/ci.yml must not reference ${legacyRef}`,
      );
    }
  });

  it('F2: enforces Node >= 22.19, working built-in node:sqlite WAL, and zero node-gyp/.node addons', () => {
    const [major, minor] = process.versions.node.split('.').map(Number);
    assert.ok(
      major > 22 || (major === 22 && minor >= 19),
      `Expected Node >= 22.19.0, got ${process.versions.node}`,
    );

    // Verify built-in node:sqlite in WAL + foreign_keys mode
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m1-sqlite-'));
    try {
      const dbPath = path.join(tmpDir, 'probe.sqlite');
      const db = new DatabaseSync(dbPath);
      try {
        const walRow = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode: string };
        assert.equal(walRow.journal_mode.toLowerCase(), 'wal');
        db.exec('PRAGMA foreign_keys = ON');
        const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
        assert.equal(fkRow.foreign_keys, 1);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const workspaceYaml = fs.readFileSync(path.join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8');
    assert.match(workspaceYaml, /onlyBuiltDependencies:\s*\[\]/);
    assert.match(workspaceYaml, /allowBuilds:\s*\{\}/);
    assert.match(workspaceYaml, /dangerouslyAllowAllBuilds:\s*false/);
    assert.match(workspaceYaml, /bufferutil/);
    assert.match(workspaceYaml, /utf-8-validate/);

    const manifestPaths = [
      'package.json',
      'packages/shared/package.json',
      'packages/daemon/package.json',
      'packages/web/package.json',
      'packages/desktop/package.json',
    ];
    for (const relManifest of manifestPaths) {
      const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relManifest), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        pnpm?: unknown;
      };
      assert.equal(pkg.pnpm, undefined, `${relManifest} must not use deprecated package.json pnpm field`);
      const allDeps = {
        ...pkg.dependencies,
        ...pkg.devDependencies,
        ...pkg.optionalDependencies,
      };
      for (const forbidden of FORBIDDEN_PACKAGES) {
        assert.equal(
          forbidden in allDeps,
          false,
          `${relManifest} must not depend on forbidden package "${forbidden}"`,
        );
      }
      if (relManifest === 'package.json') {
        assert.equal(pkg.devDependencies?.typescript, '~5.9.3');
      }
    }

    const nativeFiles: string[] = [];
    const forbiddenInstalledDirs: string[] = [];
    for (const nmRoot of [
      path.join(REPO_ROOT, 'node_modules'),
      path.join(REPO_ROOT, 'packages/shared/node_modules'),
      path.join(REPO_ROOT, 'packages/daemon/node_modules'),
      path.join(REPO_ROOT, 'packages/web/node_modules'),
      path.join(REPO_ROOT, 'packages/desktop/node_modules'),
    ]) {
      walkRealTree(nmRoot, (fullPath, name, isDir) => {
        if (!isDir && (name.endsWith('.node') || name === 'binding.gyp')) {
          nativeFiles.push(fullPath);
        }
        if (isDir && (name === 'bufferutil' || name === 'utf-8-validate')) {
          forbiddenInstalledDirs.push(fullPath);
        }
      });
    }
    assert.deepEqual(nativeFiles, [], `Found forbidden native files: ${nativeFiles.join(', ')}`);
    assert.deepEqual(
      forbiddenInstalledDirs,
      [],
      `Found forbidden native optional packages: ${forbiddenInstalledDirs.join(', ')}`,
    );
  });

  it('F2 & F3: enforces strict isomorphic purity of @agent-delegate/shared and MCP JSON Schema compatibility', () => {
    const sharedPkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'packages/shared/package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    assert.deepEqual(Object.keys(sharedPkg.dependencies ?? {}), ['zod']);
    assert.deepEqual(Object.keys(sharedPkg.devDependencies ?? {}), []);

    const sharedTsconfig = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'packages/shared/tsconfig.json'), 'utf8'),
    ) as {
      compilerOptions?: { lib?: string[]; types?: string[] };
    };
    assert.deepEqual(sharedTsconfig.compilerOptions?.lib, ['ES2023']);
    assert.deepEqual(sharedTsconfig.compilerOptions?.types, []);

    const bareNodeCoreRegex =
      /(?:from|import|require)\s*\(?\s*['"](?:fs|path|os|child_process|crypto|http|https|net|tls|sqlite|stream|url|util|events|worker_threads|zlib)(?:\/[^'"]*)?['"]/m;

    const forbiddenGlossaryTerms = [
      '项目文件夹',
      '会话组',
      '机器人模板',
      '预设提示词',
      '子进程',
      '匿名智能体',
      '自由工人',
      '插件脚本',
      '宏命令',
      '讨论串',
      '多开终端',
      '聊天主题',
      '群标签',
      '系统公告',
      '隐藏提示词',
      '聊天记录转发',
      '会议纪要',
      '主线程',
      '管理员节点',
      '主聊天框',
      '命令控制台',
      '待办列表',
      '批处理脚本',
      '工单',
      '临时备份目录',
      '开发主干',
      '工人目录',
      '子分支副本',
      '报错弹窗',
      '警告日志',
      '知识库索引',
      '历史缓存',
      '长期上下文向量',
      '隐式画像',
      '仓库标识位',
      '文件夹模式',
      '仓库内配置注入',
      '项目目录配置',
      '技能拷贝挂载',
      '破坏性卸载',
      '伪造Git提交',
      '隐藏仓库',
      '硬编码场景',
      '杂项预设',
      '估算回执',
      '虚假Token统计',
      '自由派工文本',
      '无约束并发',
      '自由聊天室',
      '无结构讨论串',
      '重复托管会话',
      '在线同步记录',
      '正则文本覆盖',
      '静默改写配置',
    ];

    for (const scanDir of [
      path.join(REPO_ROOT, 'packages/shared/src'),
      path.join(REPO_ROOT, 'packages/shared/dist'),
    ]) {
      walkRealTree(scanDir, (fullPath, name, isDir) => {
        if (isDir) return;
        if (
          name.includes('.test.') ||
          name.endsWith('.map') ||
          name.endsWith('.tsbuildinfo')
        ) {
          return;
        }
        const content = fs.readFileSync(fullPath, 'utf8');
        assert.doesNotMatch(
          content,
          /['"]node:[a-z0-9_/]+['"]/i,
          `Forbidden node:* import in ${fullPath}`,
        );
        assert.doesNotMatch(content, bareNodeCoreRegex, `Forbidden Node core import in ${fullPath}`);
        assert.doesNotMatch(content, /\bprocess\./, `Forbidden process.* reference in ${fullPath}`);
        assert.doesNotMatch(content, /\bBuffer\./, `Forbidden Buffer.* reference in ${fullPath}`);
        assert.doesNotMatch(content, /\bwindow\./, `Forbidden window.* reference in ${fullPath}`);
        assert.doesNotMatch(
          content,
          /\bdocument\./,
          `Forbidden document.* reference in ${fullPath}`,
        );
        for (const avoidTerm of forbiddenGlossaryTerms) {
          assert.equal(
            content.includes(avoidTerm),
            false,
            `Forbidden GLOSSARY Avoid term "${avoidTerm}" in ${fullPath}`,
          );
        }
        if (name.endsWith('.ts') && !name.endsWith('.d.ts')) {
          assert.doesNotMatch(
            content,
            /\benum\s+[A-Za-z_]/,
            `Forbidden TypeScript enum keyword in ${fullPath}`,
          );
        }
      });
    }

    // Verify all 7 Planner MCP tool input & output schemas + approve_tool convert cleanly to JSON Schema via @modelcontextprotocol/sdk
    assert.equal(PLANNER_MCP_TOOL_NAMES.length, 7);
    const mcpSchemas = [
      ListRosterAgentsInputSchema,
      ListRosterAgentsOutputSchema,
      ProposePlanInputSchema,
      ProposePlanOutputSchema,
      UpdatePlanDagInputSchema,
      UpdatePlanDagOutputSchema,
      InspectSubtaskInputSchema,
      InspectSubtaskOutputSchema,
      ReviewSubtaskInputSchema,
      ReviewSubtaskOutputSchema,
      SubmitFinalDeliveryInputSchema,
      SubmitFinalDeliveryOutputSchema,
      DelegateSubtaskInputSchema,
      DelegateSubtaskOutputSchema,
      ApproveToolInputSchema,
      ApproveToolOutputSchema,
    ];
    for (const schema of mcpSchemas) {
      const jsonSchema = toJsonSchemaCompat(schema) as {
        type?: string;
        properties?: Record<string, unknown>;
      };
      assert.equal(jsonSchema.type, 'object');
      assert.ok(
        jsonSchema.properties && Object.keys(jsonSchema.properties).length > 0,
        'Expected non-empty JSON Schema properties',
      );
    }
  });

  it('F3: integrates all 7 Planner MCP tools and approve_tool end-to-end over live McpServer + Client + InMemoryTransport', async () => {
    const server = new McpServer({ name: 'agent-delegate-m1-test', version: DAEMON_VERSION });

    let reviewOutputMode:
      | 'merged'
      | 'allow_paths_violation'
      | 'merge_conflict'
      | 'scheduled_changes'
      | 'scheduled_reassign'
      | 'invalid' = 'merged';
    let approveOutputMode: 'allow' | 'deny' | 'invalid' = 'allow';

    server.registerTool(
      PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS,
      {
        description: 'List roster agents',
        inputSchema: ListRosterAgentsInputSchema,
        outputSchema: ListRosterAgentsOutputSchema,
      },
      async () => ({
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          agents: [],
          activeTotalRuns: 0,
          globalMaxParallel: 4,
        },
      }),
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.PROPOSE_PLAN,
      {
        description: 'Propose plan DAG',
        inputSchema: ProposePlanInputSchema,
        outputSchema: ProposePlanOutputSchema,
      },
      async (args) => ({
        content: [{ type: 'text', text: JSON.stringify(args.subtasks[0]?.allowPaths ?? []) }],
        structuredContent: {
          planId: 'plan_1',
          status: 'awaiting_approval' as const,
          subtaskCount: args.subtasks.length,
          topologicalOrder: args.subtasks.map((s) => s.id),
          turnDirective: 'end_turn_and_await_wakeup' as const,
        },
      }),
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
      {
        description: 'Update plan DAG',
        inputSchema: UpdatePlanDagInputSchema,
        outputSchema: UpdatePlanDagOutputSchema,
      },
      async (args) => ({
        content: [{ type: 'text', text: args.reason }],
        structuredContent: {
          planId: 'plan_1',
          status: 'running' as const,
          addedIds: args.add.map((s) => s.id),
          updatedIds: args.update.map((u) => u.id),
          cancelledIds: args.cancel,
          topologicalOrder: ['A'],
          turnDirective: 'end_turn_and_await_wakeup' as const,
        },
      }),
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.INSPECT_SUBTASK,
      {
        description: 'Inspect subtask',
        inputSchema: InspectSubtaskInputSchema,
        outputSchema: InspectSubtaskOutputSchema,
      },
      async (args) => ({
        content: [{ type: 'text', text: args.subtaskId }],
        structuredContent: {
          subtaskId: args.subtaskId,
          planId: 'plan_1',
          title: 'Subtask',
          status: 'awaiting_review' as const,
          assignee: {
            kind: 'roster' as const,
            rosterAgentId: 'agent_1',
            displayName: 'Coder',
            adapterId: 'codex' as const,
          },
          allowPaths: ['packages/shared'],
          attemptCount: 1,
          summary: 'Done',
          verifyCommand: 'pnpm test',
          verifyExitCode: 0,
          verifyOutputTail: 'ok',
          changedPaths: ['packages/shared/src/index.ts'],
          outOfScopePaths: [],
          gitDiff: null,
          diffTruncated: false,
          logTail: [],
        },
      }),
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
      {
        description: 'Review subtask',
        inputSchema: ReviewSubtaskInputSchema,
        outputSchema: ReviewSubtaskOutputSchema,
      },
      async (args) => {
        const structuredByMode: Record<typeof reviewOutputMode, Record<string, unknown>> = {
          merged: {
            outcome: 'merged',
            subtaskId: args.subtaskId,
            subtaskStatus: 'merged',
            mergedCommit: 'abc1234',
            worktreeCleaned: true,
          },
          allow_paths_violation: {
            outcome: 'allow_paths_violation',
            subtaskId: args.subtaskId,
            subtaskStatus: 'merge_conflict',
            outOfScopePaths: ['SPEC.md'],
            message: 'Out of allowPaths scope',
          },
          merge_conflict: {
            outcome: 'merge_conflict',
            subtaskId: args.subtaskId,
            subtaskStatus: 'merge_conflict',
            conflictFiles: ['packages/shared/src/index.ts'],
            conflictDetails: 'conflict details',
          },
          scheduled_changes: {
            outcome: 'scheduled_changes',
            subtaskId: args.subtaskId,
            subtaskStatus: 'changes_requested',
            turnDirective: 'end_turn_and_await_wakeup',
          },
          scheduled_reassign: {
            outcome: 'scheduled_reassign',
            subtaskId: args.subtaskId,
            subtaskStatus: 'changes_requested',
            keepChanges: true,
            turnDirective: 'end_turn_and_await_wakeup',
          },
          invalid: {
            outcome: 'merged',
            subtaskId: args.subtaskId,
            subtaskStatus: 'merged',
          },
        };
        return {
          content: [{ type: 'text', text: reviewOutputMode }],
          structuredContent: structuredByMode[reviewOutputMode],
        };
      },
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY,
      {
        description: 'Submit final delivery',
        inputSchema: SubmitFinalDeliveryInputSchema,
        outputSchema: SubmitFinalDeliveryOutputSchema,
      },
      async () => ({
        content: [{ type: 'text', text: 'submitted' }],
        structuredContent: {
          planId: 'plan_1',
          status: 'ready_to_merge' as const,
          integrationBranch: 'integration/plan_1',
          targetBranch: 'main',
          mergedSubtaskIds: ['A'],
          totalChangedFiles: 2,
          turnDirective: 'delivery_submitted' as const,
        },
      }),
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.DELEGATE_SUBTASK,
      {
        description: 'Delegate subtask',
        inputSchema: DelegateSubtaskInputSchema,
        outputSchema: DelegateSubtaskOutputSchema,
      },
      async (args) => ({
        content: [{ type: 'text', text: args.title }],
        structuredContent: {
          delegationId: 'del_1',
          subtaskId: 'st_del_1',
          status: 'pending' as const,
          assigneeRosterId: args.assigneeRosterId,
          isolationUsed: args.isolationPreference,
          summary: `Delegated ${args.title}`,
        },
      }),
    );

    server.registerTool(
      PERMISSION_MCP_TOOL_NAME,
      {
        description: 'Approve tool execution',
        inputSchema: ApproveToolInputSchema,
        outputSchema: ApproveToolOutputSchema,
      },
      async (args) => {
        const structuredByMode: Record<typeof approveOutputMode, Record<string, unknown>> = {
          allow: {
            behavior: 'allow',
            decision: 'allow_once',
            updatedInput: args.input,
          },
          deny: {
            behavior: 'deny',
            decision: 'deny',
            message: 'Denied by policy',
          },
          invalid: {
            behavior: 'deny',
          },
        };
        return {
          content: [{ type: 'text', text: approveOutputMode }],
          structuredContent: structuredByMode[approveOutputMode],
        };
      },
    );

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'agent-delegate-m1-client', version: DAEMON_VERSION });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      const byName = new Map(listed.tools.map((t) => [t.name, t]));
      assert.equal(byName.size, 8);

      const expectedToolProps: Record<
        string,
        { inputProps: readonly string[]; required?: readonly string[]; outputProps: readonly string[] }
      > = {
        list_roster_agents: {
          inputProps: ['includeUnavailable'],
          outputProps: ['agents', 'activeTotalRuns', 'globalMaxParallel'],
        },
        propose_plan: {
          inputProps: ['title', 'summary', 'subtasks'],
          required: ['title', 'summary', 'subtasks'],
          outputProps: ['planId', 'status', 'subtaskCount', 'topologicalOrder', 'turnDirective'],
        },
        update_plan_dag: {
          inputProps: ['add', 'update', 'cancel', 'reason'],
          required: ['reason'],
          outputProps: [
            'planId',
            'status',
            'addedIds',
            'updatedIds',
            'cancelledIds',
            'topologicalOrder',
            'turnDirective',
          ],
        },
        inspect_subtask: {
          inputProps: ['subtaskId', 'includeDiff', 'logTailLines'],
          required: ['subtaskId'],
          outputProps: ['subtaskId', 'planId', 'title', 'status', 'assignee', 'allowPaths'],
        },
        review_subtask: {
          inputProps: ['subtaskId', 'verdict', 'feedback', 'reassignTo'],
          required: ['subtaskId', 'verdict'],
          outputProps: ['outcome', 'subtaskId', 'subtaskStatus', 'mergedCommit', 'conflictFiles'],
        },
        submit_final_delivery: {
          inputProps: ['summary', 'verificationNotes'],
          required: ['summary', 'verificationNotes'],
          outputProps: ['planId', 'status', 'integrationBranch', 'targetBranch', 'turnDirective'],
        },
        delegate_subtask: {
          inputProps: ['title', 'prompt', 'assigneeRosterId', 'allowPaths', 'isolationPreference'],
          required: ['title', 'prompt', 'assigneeRosterId'],
          outputProps: ['delegationId', 'subtaskId', 'status', 'assigneeRosterId', 'isolationUsed', 'summary'],
        },
        approve_tool: {
          inputProps: ['tool_name', 'input', 'tool_use_id'],
          required: ['tool_name'],
          outputProps: ['behavior', 'decision', 'updatedInput', 'message'],
        },
      };

      for (const [toolName, spec] of Object.entries(expectedToolProps)) {
        const tool = byName.get(toolName);
        assert.ok(tool, `Expected tool ${toolName} to be listed`);
        assert.equal(tool.inputSchema.type, 'object');
        const inPropKeys = Object.keys(tool.inputSchema.properties ?? {});
        for (const prop of spec.inputProps) {
          assert.ok(
            inPropKeys.includes(prop),
            `Tool ${toolName} inputSchema missing property "${prop}" (got ${inPropKeys.join(', ')})`,
          );
        }
        if (spec.required) {
          assert.deepEqual(tool.inputSchema.required, [...spec.required]);
        }
        assert.equal(tool.outputSchema?.type, 'object', `Tool ${toolName} must expose object outputSchema`);
        const outPropKeys = Object.keys(tool.outputSchema?.properties ?? {});
        for (const prop of spec.outputProps) {
          assert.ok(
            outPropKeys.includes(prop),
            `Tool ${toolName} outputSchema missing property "${prop}"`,
          );
        }
      }

      // propose_plan: executes allowPath normalization + validates structuredContent
      const proposeOk = await client.callTool({
        name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
        arguments: {
          title: 'Plan',
          summary: 'Summary',
          subtasks: [
            {
              id: 'A',
              title: 'Task A',
              prompt: 'Implement A',
              assigneeRosterId: 'agent_1',
              allowPaths: ['packages/shared/'],
            },
          ],
        },
      });
      assert.notEqual(proposeOk.isError, true);
      assert.deepEqual(proposeOk.structuredContent, {
        planId: 'plan_1',
        status: 'awaiting_approval',
        subtaskCount: 1,
        topologicalOrder: ['A'],
        turnDirective: 'end_turn_and_await_wakeup',
      });
      const firstContent = Array.isArray(proposeOk.content) ? proposeOk.content[0] : undefined;
      assert.equal(firstContent?.type, 'text');
      if (firstContent?.type === 'text') {
        assert.equal(firstContent.text, '["packages/shared"]');
      }

      // propose_plan: rejects cyclic DAG via .superRefine on live tools/call
      const proposeCycle = await client.callTool({
        name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
        arguments: {
          title: 'Cyclic',
          summary: 'Bad DAG',
          subtasks: [
            { id: 'A', title: 'A', prompt: 'p', dependsOn: ['B'], assigneeRosterId: 'agent_1' },
            { id: 'B', title: 'B', prompt: 'p', dependsOn: ['A'], assigneeRosterId: 'agent_1' },
          ],
        },
      });
      assert.equal(proposeCycle.isError, true);

      // update_plan_dag: rejects empty patch via .superRefine
      const emptyUpdate = await client.callTool({
        name: PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
        arguments: { reason: 'Empty no-op' },
      });
      assert.equal(emptyUpdate.isError, true);

      // review_subtask: succeeds for all 5 valid outcome variants and fails on invalid branch output
      for (const mode of [
        'merged',
        'allow_paths_violation',
        'merge_conflict',
        'scheduled_changes',
        'scheduled_reassign',
      ] as const) {
        reviewOutputMode = mode;
        const reviewRes = await client.callTool({
          name: PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
          arguments: { subtaskId: 'A', verdict: 'accept_and_merge' },
        });
        assert.notEqual(reviewRes.isError, true, `review_subtask mode=${mode} should succeed`);
      }
      reviewOutputMode = 'invalid';
      const invalidReviewRes = await client.callTool({
        name: PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
        arguments: { subtaskId: 'A', verdict: 'accept_and_merge' },
      });
      assert.equal(invalidReviewRes.isError, true);

      // approve_tool: succeeds for allow and deny branches and fails on invalid branch output
      approveOutputMode = 'allow';
      const allowRes = await client.callTool({
        name: PERMISSION_MCP_TOOL_NAME,
        arguments: { tool_name: 'Bash', input: { command: 'ls' } },
      });
      assert.notEqual(allowRes.isError, true);

      approveOutputMode = 'deny';
      const denyRes = await client.callTool({
        name: PERMISSION_MCP_TOOL_NAME,
        arguments: { tool_name: 'Bash', input: { command: 'rm -rf /' } },
      });
      assert.notEqual(denyRes.isError, true);

      approveOutputMode = 'invalid';
      const invalidApproveRes = await client.callTool({
        name: PERMISSION_MCP_TOOL_NAME,
        arguments: { tool_name: 'Bash', input: { command: 'ls' } },
      });
      assert.equal(invalidApproveRes.isError, true);

      // Verify legacy McpServer.tool(name, schema.shape, cb) succeeds for all 8 schemas
      const legacyServer = new McpServer({ name: 'legacy-shape-check', version: DAEMON_VERSION });
      for (const [name, schema] of [
        [PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS, ListRosterAgentsInputSchema],
        [PLANNER_MCP_TOOLS.PROPOSE_PLAN, ProposePlanInputSchema],
        [PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG, UpdatePlanDagInputSchema],
        [PLANNER_MCP_TOOLS.INSPECT_SUBTASK, InspectSubtaskInputSchema],
        [PLANNER_MCP_TOOLS.REVIEW_SUBTASK, ReviewSubtaskInputSchema],
        [PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY, SubmitFinalDeliveryInputSchema],
        [PLANNER_MCP_TOOLS.DELEGATE_SUBTASK, DelegateSubtaskInputSchema],
        [PERMISSION_MCP_TOOL_NAME, ApproveToolInputSchema],
      ] as const) {
        assert.ok(schema.shape, `Schema for ${name} must expose .shape`);
        legacyServer.tool(name, schema.shape, async () => ({
          content: [{ type: 'text' as const, text: 'ok' }],
        }));
      }
      await legacyServer.close();
    } finally {
      await client.close();
      await server.close();
    }
  });
});
