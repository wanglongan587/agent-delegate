import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  type ContextBriefingPayload,
  ContextBriefingPayloadSchema,
  EntityIdSchema,
  type HandoffNativeSessionRequest,
  HandoffNativeSessionRequestSchema,
  type HandoffNativeSessionResponse,
  HandoffNativeSessionResponseSchema,
  type IsolationMode,
  type NativeSessionSummary,
  type NormalizedSessionNode,
  type PlannerChannel,
  type RosterAgent,
  type ScenarioProfile,
  type Workspace,
} from '@agent-delegate/shared';
import type { ChannelsRepository } from '../db/repositories/channels.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { ScenarioProfilesRepository } from '../db/repositories/scenarios.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import { extractToolTargets } from '../drivers/core/tool-categorizer.js';
import type { GroupService } from '../group/group-service.js';
import { buildScrubbedEnv } from '../planner/worktree-manager.js';
import { DaemonServiceError } from '../services/service-errors.js';
import type { NativeSessionIndexer } from './native-session-indexer.js';
import { safeJsonParse, sliceUtf8ByByteLimit } from './parsers/index.js';

const execFileAsync = promisify(execFile);

export const BRIEFING_MIN_BYTES = 2048;
export const BRIEFING_MAX_BYTES = 4096;
export const MAX_CUSTOM_BRIEFING_BYTES = 16 * 1024;

export interface BriefingExtractorOptions {
  readonly nativeSessionIndexer: NativeSessionIndexer;
  readonly workspacesRepo: WorkspacesRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly scenarioProfilesRepo?: ScenarioProfilesRepository;
  readonly groupService: GroupService;
  readonly now?: () => string;
}

export interface ExtractBriefingInput {
  readonly session: NativeSessionSummary;
  readonly nodes: readonly NormalizedSessionNode[];
  readonly targetCwd: string | null;
  readonly targetWorkspaceName?: string | null;
  readonly gitStatusHintOverride?: string | null;
}

function cleanLine(text: string): string {
  return text.replace(/\0/g, '').replace(/\r\n/g, '\n').trim();
}

function extractTargetsFromToolNode(node: NormalizedSessionNode): string[] {
  const candidates = new Set<string>();

  if (node.rawToolCommand) {
    const trimmed = node.rawToolCommand.trim();
    if (trimmed.length > 0) {
      const parsed = trimmed.startsWith('{') ? safeJsonParse(trimmed) : null;
      if (parsed !== null) {
        for (const p of extractToolTargets(node.toolName ?? 'tool', parsed).targetPaths) {
          candidates.add(p);
        }
      } else if (
        node.toolCategory === 'edit' ||
        node.toolCategory === 'read' ||
        node.toolCategory === 'search'
      ) {
        candidates.add(trimmed);
      }
    }
  }

  // Also parse structured arguments or diff headers from node.text
  const colonIdx = node.text.indexOf(':');
  if (colonIdx > 0) {
    const afterColon = node.text.slice(colonIdx + 1).split('\n→')[0]?.trim() ?? '';
    if (afterColon.startsWith('{')) {
      const parsed = safeJsonParse(afterColon);
      if (parsed !== null) {
        for (const p of extractToolTargets(node.toolName ?? 'tool', parsed).targetPaths) {
          candidates.add(p);
        }
      }
    } else if (
      afterColon.length > 0 &&
      afterColon.length <= 260 &&
      !afterColon.includes(' ') &&
      (afterColon.includes('/') || afterColon.includes('\\') || /\.[A-Za-z0-9]{1,10}$/.test(afterColon))
    ) {
      candidates.add(afterColon);
    }
  }

  for (const p of extractToolTargets(node.toolName ?? 'tool', node.text).targetPaths) {
    candidates.add(p);
  }

  return [...candidates]
    .map((p) => p.replace(/\\/g, '/').trim())
    .filter((p) => p.length > 0 && !p.startsWith('http://') && !p.startsWith('https://'));
}

async function readGitStatusShort(targetCwd: string | null): Promise<string | null> {
  if (targetCwd === null || targetCwd.trim().length === 0) {
    return null;
  }
  const resolved = path.resolve(targetCwd);
  if (!fs.existsSync(resolved) || !fs.existsSync(path.join(resolved, '.git'))) {
    return null;
  }
  try {
    const res = await execFileAsync(
      'git',
      ['--no-optional-locks', '-c', 'core.quotepath=false', 'status', '--short'],
      {
        cwd: resolved,
        env: buildScrubbedEnv(),
        timeout: 2000,
        maxBuffer: 256 * 1024,
        encoding: 'utf8',
      },
    );
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0)
      .slice(0, 25);
    return lines.length > 0 ? lines.join('\n') : '(clean working tree)';
  } catch {
    return null;
  }
}

interface RenderSectionsInput {
  readonly session: NativeSessionSummary;
  readonly goalSummary: string;
  readonly modifiedFiles: readonly string[];
  readonly inspectedFiles: readonly string[];
  readonly keyConclusions: readonly string[];
  readonly stopReasonDetail: string | null;
  readonly gitStatusHint: string | null;
  readonly targetCwd: string | null;
  readonly targetWorkspaceName: string | null;
  readonly digestLines: readonly string[];
  readonly protocolLines: readonly string[];
}

function renderBriefingMarkdown(input: RenderSectionsInput): string {
  const s = input.session;
  const modBlock =
    input.modifiedFiles.length > 0
      ? input.modifiedFiles.map((f) => `- \`${f}\``).join('\n')
      : '- （原始会话未记录明确的编辑工具文件目标）';
  const inspBlock =
    input.inspectedFiles.length > 0
      ? input.inspectedFiles.map((f) => `- \`${f}\``).join('\n')
      : '- （原始会话未记录额外的只读查阅路径）';
  const concBlock =
    input.keyConclusions.length > 0
      ? input.keyConclusions.map((c, idx) => `${idx + 1}. ${c}`).join('\n')
      : '- （原始会话暂无助手输出摘要；请直接核对目标目录文件与用户目标。）';
  const stopLine = input.stopReasonDetail
    ? `- 状态：\`${s.endReason}\` — ${input.stopReasonDetail}`
    : `- 状态：\`${s.endReason}\``;
  const gitBlock =
    input.gitStatusHint !== null
      ? `\`\`\`text\n${input.gitStatusHint}\n\`\`\``
      : '- （非 Git 仓库或虚拟空间，无本地 Git 工作区状态）';

  const parts: string[] = [
    '# 跨工具会话交接简报',
    '',
    '## 原任务目标',
    input.goalSummary,
    '',
    '## 已修改文件',
    modBlock,
    '',
    '## 已查阅文件',
    inspBlock,
    '',
    '## 关键结论与上下文',
    concBlock,
    '',
    '## 停止/中断原因',
    stopLine,
    '',
    '## 目标目录实时状态',
    gitBlock,
    '',
    '## 原始会话元数据与续接检查清单',
    `- 来源工具：\`${s.source}\` | 会话 ID：\`${s.nativeSessionId}\` | 存储格式：\`${s.storageKind ?? 'unknown'}\``,
    `- 原始标题：${s.title}`,
    `- 原始目录：\`${s.cwd ?? '（无目录记录）'}\` | 分支：\`${s.branch ?? '（未知）'}\` | 模型：\`${s.model ?? '（未知）'}\``,
    `- 轮次统计：\`${s.turnCount}\` 轮 | 来源文件：\`${s.filePath}\``,
    `- 目标空间：${input.targetWorkspaceName ?? '（未绑定）'} | 目标目录：\`${input.targetCwd ?? '（虚拟空间无目录）'}\``,
  ];

  if (input.digestLines.length > 0) {
    parts.push('', '### 原始节点摘录', ...input.digestLines);
  }
  if (input.protocolLines.length > 0) {
    parts.push('', '### 接力核查清单', ...input.protocolLines);
  }

  return parts.join('\n');
}

const DETERMINISTIC_PROTOCOL_STEPS: readonly string[] = [
  '1. **核实工作区现状**：在执行任何编辑之前，先读取目标目录中的关键配置文件与最近变更文件，不得直接假设原始会话记录的旧状态仍然成立。',
  '2. **确认未完成工具调用**：若原会话停止原因为 `interrupted` 或 `error_cascade`，优先检查最后一次失败命令或中断操作涉及的文件是否处于半成品状态。',
  '3. **复核修改边界与依赖**：对照「已修改文件」与「已查阅文件」列表，检查接口契约、类型定义及上下游调用方是否同步更新，避免遗漏关联模块。',
  '4. **执行本地验证基线**：在给出最终结论或提交改动前，针对受影响模块运行构建、类型检查与自动化测试，并以真实命令输出作为验证依据。',
  '5. **保持上下文连续性**：沿用原任务目标与已确认的设计约束；如发现目标目录与原会话假设存在冲突，先向用户或规划者报告差异并确认方案。',
  '6. **最小增量推进原则**：优先复用目标目录已有模块与约定，避免重复引入冗余抽象或修改无关文件；每完成一个阶段检查即验证工作树整洁度。',
  '7. **安全与只读隔离准则**：若当前工作区为虚拟空间或仅限方案讨论，严禁臆造文件改动或工具执行结果；仅陈述可直接观察与验证的事实。',
  '8. **输出结构化交接回执**：完成续接阶段任务后，明确列出实际核验过的路径、变更点、剩余风险与下一步建议，便于后续追踪与审查。',
  '9. **回溯来源会话细节**：如本简报摘要不足以覆盖某段具体报错或历史决策，可依据元数据中的来源会话 ID 与文件路径查阅原始记录，但禁止修改外部工具目录。',
];

function fitMarkdownToBriefRange(base: {
  readonly session: NativeSessionSummary;
  readonly nodes: readonly NormalizedSessionNode[];
  readonly goalSummary: string;
  readonly modifiedFiles: readonly string[];
  readonly inspectedFiles: readonly string[];
  readonly keyConclusions: readonly string[];
  readonly stopReasonDetail: string | null;
  readonly gitStatusHint: string | null;
  readonly targetCwd: string | null;
  readonly targetWorkspaceName: string | null;
}): string {
  // Build deterministic chronological digest snippets from real parsed nodes (never fabricated)
  const realDigestLines: string[] = [];
  for (const node of base.nodes.slice(0, 12)) {
    if (node.redactedZdr) continue;
    const cleaned = cleanLine(node.text).replace(/\s+/g, ' ');
    if (cleaned.length === 0) continue;
    const roleTag =
      node.role === 'user'
        ? 'User'
        : node.role === 'assistant'
          ? 'Assistant'
          : node.role === 'tool'
            ? `Tool(${node.toolName ?? 'tool'})`
            : 'System';
    realDigestLines.push(`- [${roleTag}] ${sliceUtf8ByByteLimit(cleaned, 220)}`);
  }

  let goalSummary = base.goalSummary;
  let modifiedFiles = [...base.modifiedFiles];
  let inspectedFiles = [...base.inspectedFiles];
  let keyConclusions = [...base.keyConclusions];
  let stopReasonDetail = base.stopReasonDetail;
  let gitStatusHint = base.gitStatusHint;
  let sessionMeta = base.session;
  let targetCwd = base.targetCwd;
  let digestLines = [...realDigestLines];
  let protocolLines: string[] = DETERMINISTIC_PROTOCOL_STEPS.slice(0, 4);

  const render = (): string =>
    renderBriefingMarkdown({
      session: sessionMeta,
      goalSummary,
      modifiedFiles,
      inspectedFiles,
      keyConclusions,
      stopReasonDetail,
      gitStatusHint,
      targetCwd,
      targetWorkspaceName: base.targetWorkspaceName,
      digestLines,
      protocolLines,
    });

  let md = render();

  // Phase A: Expand if < BRIEFING_MIN_BYTES (2048) using verified real digest + deterministic protocol steps
  if (Buffer.byteLength(md, 'utf8') < BRIEFING_MIN_BYTES) {
    for (let i = protocolLines.length; i < DETERMINISTIC_PROTOCOL_STEPS.length; i += 1) {
      const candidateProtocol = [...protocolLines, DETERMINISTIC_PROTOCOL_STEPS[i]!];
      const candidateMd = renderBriefingMarkdown({
        session: sessionMeta,
        goalSummary,
        modifiedFiles,
        inspectedFiles,
        keyConclusions,
        stopReasonDetail,
        gitStatusHint,
        targetCwd,
        targetWorkspaceName: base.targetWorkspaceName,
        digestLines,
        protocolLines: candidateProtocol,
      });
      if (Buffer.byteLength(candidateMd, 'utf8') <= BRIEFING_MAX_BYTES) {
        protocolLines = candidateProtocol;
        md = candidateMd;
      }
      if (Buffer.byteLength(md, 'utf8') >= BRIEFING_MIN_BYTES) {
        break;
      }
    }
  }

  // If still < 2048 bytes (e.g., 0-node empty session), append deterministic environment & verification guidance notes
  const extraGuidanceNotes = [
    '- **编码与边界检查**：所有文本截断与简报生成均遵循 UTF-8 码点安全边界，防止多字节字符损坏；目标目录下任何既有改动须通过本地工具重新核实。',
    '- **只读外部保护声明**：AgentDelegate 对历史工具目录保持严格只读，原始会话文件不会在本工作区续接过程中被改写或回写。',
    '- **回退与容错提示**：若目标目录下相关文件已被重命名或删除，请在首轮回复中明确列出缺失项，并结合当前目录结构重新定位实现入口。',
  ];
  for (const note of extraGuidanceNotes) {
    if (Buffer.byteLength(md, 'utf8') >= BRIEFING_MIN_BYTES) {
      break;
    }
    const candidateProtocol = [...protocolLines, note];
    const candidateMd = renderBriefingMarkdown({
      session: sessionMeta,
      goalSummary,
      modifiedFiles,
      inspectedFiles,
      keyConclusions,
      stopReasonDetail,
      gitStatusHint,
      targetCwd,
      targetWorkspaceName: base.targetWorkspaceName,
      digestLines,
      protocolLines: candidateProtocol,
    });
    if (Buffer.byteLength(candidateMd, 'utf8') <= BRIEFING_MAX_BYTES) {
      protocolLines = candidateProtocol;
      md = candidateMd;
    }
  }

  // Phase B: Shrink progressively if > BRIEFING_MAX_BYTES (4096)
  while (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES && digestLines.length > 0) {
    digestLines = digestLines.slice(0, -1);
    md = render();
  }
  while (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES && protocolLines.length > 2) {
    protocolLines = protocolLines.slice(0, -1);
    md = render();
  }
  while (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES && inspectedFiles.length > 5) {
    inspectedFiles = inspectedFiles.slice(0, -1);
    md = render();
  }
  while (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES && modifiedFiles.length > 5) {
    modifiedFiles = modifiedFiles.slice(0, -1);
    md = render();
  }
  while (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES && keyConclusions.length > 2) {
    keyConclusions = keyConclusions.slice(1);
    md = render();
  }
  if (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES) {
    keyConclusions = keyConclusions.map((c) => sliceUtf8ByByteLimit(c, 180));
    md = render();
  }
  if (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES) {
    goalSummary = sliceUtf8ByByteLimit(goalSummary, 320);
    md = render();
  }
  if (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES && gitStatusHint !== null) {
    gitStatusHint = sliceUtf8ByByteLimit(gitStatusHint, 280);
    md = render();
  }
  if (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES && stopReasonDetail !== null) {
    stopReasonDetail = sliceUtf8ByByteLimit(stopReasonDetail, 180);
    md = render();
  }
  if (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES) {
    inspectedFiles = inspectedFiles.slice(0, 2).map((p) => sliceUtf8ByByteLimit(p, 100));
    modifiedFiles = modifiedFiles.slice(0, 3).map((p) => sliceUtf8ByByteLimit(p, 100));
    md = render();
  }
  if (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES) {
    sessionMeta = {
      ...sessionMeta,
      title: sliceUtf8ByByteLimit(sessionMeta.title, 80),
      cwd: sessionMeta.cwd !== null ? sliceUtf8ByByteLimit(sessionMeta.cwd, 120) : null,
      filePath: sliceUtf8ByByteLimit(sessionMeta.filePath, 140),
    };
    targetCwd = targetCwd !== null ? sliceUtf8ByByteLimit(targetCwd, 120) : null;
    md = render();
  }
  if (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES) {
    protocolLines = [];
    md = render();
  }
  if (Buffer.byteLength(md, 'utf8') > BRIEFING_MAX_BYTES) {
    md = sliceUtf8ByByteLimit(md, BRIEFING_MAX_BYTES);
  }

  return md;
}

export class BriefingExtractor {
  private readonly nativeSessionIndexer: NativeSessionIndexer;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly channelsRepo: ChannelsRepository;
  private readonly rosterAgentsRepo: RosterAgentsRepository;
  private readonly scenarioProfilesRepo: ScenarioProfilesRepository | undefined;
  private readonly groupService: GroupService;
  private readonly now: () => string;

  constructor(options: BriefingExtractorOptions) {
    this.nativeSessionIndexer = options.nativeSessionIndexer;
    this.workspacesRepo = options.workspacesRepo;
    this.channelsRepo = options.channelsRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.scenarioProfilesRepo = options.scenarioProfilesRepo;
    this.groupService = options.groupService;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async extractBriefing(input: ExtractBriefingInput): Promise<ContextBriefingPayload> {
    const { session, nodes, targetCwd } = input;
    const userPrompts = nodes
      .filter((n) => n.role === 'user')
      .map((n) => cleanLine(n.text))
      .filter((t) => t.length > 0);
    const goalSummary =
      userPrompts.length > 0
        ? sliceUtf8ByByteLimit(userPrompts.slice(0, 2).join('\n\n'), 600)
        : sliceUtf8ByByteLimit(session.title || session.nativeSessionId, 300);

    const modifiedSet = new Set<string>();
    const inspectedSet = new Set<string>();
    for (const node of nodes) {
      if (node.role !== 'tool') continue;
      if (node.toolCategory === 'edit') {
        for (const p of extractTargetsFromToolNode(node)) {
          modifiedSet.add(p);
        }
      } else if (node.toolCategory === 'read' || node.toolCategory === 'search') {
        for (const p of extractTargetsFromToolNode(node)) {
          inspectedSet.add(p);
        }
      }
    }
    const modifiedFiles = [...modifiedSet].slice(0, 40);
    const inspectedFiles = [...inspectedSet].filter((p) => !modifiedSet.has(p)).slice(0, 40);

    const assistantReplies = nodes
      .filter((n) => n.role === 'assistant' && !n.redactedZdr)
      .map((n) => cleanLine(n.text))
      .filter((t) => t.length > 0);
    const keyConclusions = assistantReplies
      .slice(-5)
      .map((t) => sliceUtf8ByByteLimit(t.replace(/\s+/g, ' '), 280));

    let stopReasonDetail: string | null = null;
    if (session.endReason === 'interrupted' || session.endReason === 'error_cascade') {
      const reversed = [...nodes].reverse();
      const failingNode = reversed.find(
        (n) =>
          n.interrupted === true ||
          (n.role === 'tool' && /\b(error|failed|exception|errno|enoent|eacces|timed out)\b/i.test(n.text)) ||
          (n.role === 'system' && /\b(error|failed|exception|fatal)\b/i.test(n.text)),
      );
      if (failingNode) {
        stopReasonDetail = sliceUtf8ByByteLimit(
          cleanLine(failingNode.text).replace(/\s+/g, ' '),
          240,
        );
      } else {
        stopReasonDetail =
          session.endReason === 'interrupted'
            ? '会话在工具调用或生成过程中被中断。'
            : '会话因连续工具/执行错误中止。';
      }
    } else if (session.endReason === 'abandoned') {
      stopReasonDetail = '用户发送请求后未产生完整助手回复。';
    }

    const gitStatusHint =
      input.gitStatusHintOverride !== undefined
        ? input.gitStatusHintOverride
        : await readGitStatusShort(targetCwd);

    const markdown = fitMarkdownToBriefRange({
      session,
      nodes,
      goalSummary,
      modifiedFiles,
      inspectedFiles,
      keyConclusions,
      stopReasonDetail,
      gitStatusHint,
      targetCwd,
      targetWorkspaceName: input.targetWorkspaceName ?? null,
    });

    const byteLength = Buffer.byteLength(markdown, 'utf8');

    return ContextBriefingPayloadSchema.parse({
      sourceSessionId: session.id,
      source: session.source,
      title: session.title,
      goalSummary,
      modifiedFiles,
      inspectedFiles,
      keyConclusions,
      stopReason: session.endReason,
      stopReasonDetail,
      gitStatusHint,
      byteLength,
      markdown,
      generatedAt: this.now(),
    });
  }

  async getBriefing(opts: {
    readonly sessionId: string;
    readonly targetWorkspaceId?: string;
    readonly branchId?: string;
  }): Promise<ContextBriefingPayload> {
    let targetCwd: string | null = null;
    let targetWorkspaceName: string | null = null;

    if (opts.targetWorkspaceId !== undefined) {
      const validWsId = EntityIdSchema.safeParse(opts.targetWorkspaceId);
      if (!validWsId.success) {
        throw new DaemonServiceError(
          400,
          'INVALID_ID',
          `Invalid workspace id "${String(opts.targetWorkspaceId)}".`,
        );
      }
      const workspace = this.workspacesRepo.findById(validWsId.data);
      if (workspace === null) {
        throw new DaemonServiceError(
          404,
          'WORKSPACE_NOT_FOUND',
          `Workspace "${validWsId.data}" not found.`,
        );
      }
      targetCwd = workspace.repoPath;
      targetWorkspaceName = workspace.name;
    }

    const transcript = await this.nativeSessionIndexer.getTranscript(opts.sessionId, opts.branchId);
    if (opts.targetWorkspaceId === undefined) {
      targetCwd = transcript.session.cwd;
      targetWorkspaceName = transcript.session.projectName;
    }

    return this.extractBriefing({
      session: transcript.session,
      nodes: transcript.nodes,
      targetCwd,
      targetWorkspaceName,
    });
  }

  private resolveWorkspace(workspaceId: string): Workspace {
    const validId = EntityIdSchema.safeParse(workspaceId);
    if (!validId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid workspace id "${String(workspaceId)}".`);
    }
    const ws = this.workspacesRepo.findById(validId.data);
    if (ws === null) {
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${validId.data}" not found.`);
    }
    return ws;
  }

  private resolveTargetRole(
    explicitRoleId: string | undefined,
    scenario: ScenarioProfile | null,
    existingChannel: PlannerChannel | null,
  ): RosterAgent | null {
    if (explicitRoleId !== undefined) {
      const agent = this.rosterAgentsRepo.findById(explicitRoleId);
      if (agent === null) {
        throw new DaemonServiceError(
          404,
          'ROSTER_AGENT_NOT_FOUND',
          `RosterAgent "${explicitRoleId}" not found.`,
        );
      }
      if (!agent.enabled) {
        throw new DaemonServiceError(
          400,
          'ROSTER_AGENT_DISABLED',
          `RosterAgent "${agent.id}" is disabled.`,
        );
      }
      return agent;
    }

    const candidateIds = [
      scenario?.defaultRoleId,
      existingChannel?.defaultRoleId,
      existingChannel?.plannerAgentId,
      'preset_main_planner',
    ].filter((id): id is string => typeof id === 'string' && id.length > 0);

    for (const id of candidateIds) {
      const a = this.rosterAgentsRepo.findById(id);
      if (a !== null && a.enabled) {
        return a;
      }
    }

    const allEnabled = this.rosterAgentsRepo.list().filter((a) => a.enabled);
    return allEnabled[0] ?? null;
  }

  async handoff(sessionId: string, rawInput: unknown): Promise<HandoffNativeSessionResponse> {
    const parsed = HandoffNativeSessionRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid handoff request.', {
        details: parsed.error.issues,
      });
    }
    const req: HandoffNativeSessionRequest = parsed.data;
    const workspace = this.resolveWorkspace(req.targetWorkspaceId);

    let scenario: ScenarioProfile | null = null;
    if (req.scenarioProfileId !== undefined && req.scenarioProfileId !== null) {
      if (this.scenarioProfilesRepo === undefined) {
        throw new DaemonServiceError(
          404,
          'SCENARIO_PROFILE_NOT_FOUND',
          `ScenarioProfile "${req.scenarioProfileId}" not found.`,
        );
      }
      scenario = this.scenarioProfilesRepo.findById(req.scenarioProfileId);
      if (scenario === null) {
        throw new DaemonServiceError(
          404,
          'SCENARIO_PROFILE_NOT_FOUND',
          `ScenarioProfile "${req.scenarioProfileId}" not found.`,
        );
      }
    }

    let existingChannel: PlannerChannel | null = null;
    if (req.targetChannelId !== undefined) {
      const ch = this.channelsRepo.findById(req.targetChannelId);
      if (ch === null) {
        throw new DaemonServiceError(
          404,
          'CHANNEL_NOT_FOUND',
          `Channel "${req.targetChannelId}" not found.`,
        );
      }
      if (ch.workspaceId !== workspace.id) {
        throw new DaemonServiceError(
          400,
          'CHANNEL_WORKSPACE_MISMATCH',
          `Channel "${ch.id}" does not belong to workspace "${workspace.id}".`,
        );
      }
      if (ch.type !== 'planner') {
        throw new DaemonServiceError(
          400,
          'INVALID_CHANNEL_TYPE',
          `Handoff requires a "planner" channel; "${ch.id}" is "${ch.type}".`,
        );
      }
      existingChannel = ch;
    }

    const resolvedAgent = this.resolveTargetRole(req.targetRoleId, scenario, existingChannel);

    let briefing = await this.getBriefing({
      sessionId,
      targetWorkspaceId: workspace.id,
      ...(req.branchId !== undefined ? { branchId: req.branchId } : {}),
    });

    if (req.briefingMarkdown !== undefined) {
      const edited = req.briefingMarkdown.trim();
      if (edited.length === 0) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'briefingMarkdown must not be empty.');
      }
      const editedBytes = Buffer.byteLength(req.briefingMarkdown, 'utf8');
      if (editedBytes > MAX_CUSTOM_BRIEFING_BYTES) {
        throw new DaemonServiceError(
          400,
          'BRIEFING_TOO_LARGE',
          `briefingMarkdown (${editedBytes} bytes) exceeds 16 KiB limit.`,
        );
      }
      briefing = ContextBriefingPayloadSchema.parse({
        ...briefing,
        markdown: req.briefingMarkdown,
        byteLength: editedBytes,
      });
    }

    const effectiveIsolationMode: IsolationMode =
      workspace.kind === 'git'
        ? (req.isolationMode ?? scenario?.isolationMode ?? 'worktree')
        : 'local';
    const safePlannerAgentId =
      resolvedAgent !== null && resolvedAgent.canDelegate ? resolvedAgent.id : null;
    const safeDefaultRoleId = resolvedAgent?.id ?? null;

    let channel: PlannerChannel;
    if (existingChannel !== null) {
      channel = this.groupService.updateChannel(existingChannel.id, {
        ...(resolvedAgent !== null
          ? {
              plannerAgentId: safePlannerAgentId,
              defaultRoleId: safeDefaultRoleId,
            }
          : {}),
        ...(req.scenarioProfileId !== undefined ? { activeScenarioId: req.scenarioProfileId } : {}),
        isolationMode: effectiveIsolationMode,
      }) as PlannerChannel;
    } else {
      const title =
        req.title?.trim() ||
        `交接 · ${briefing.title.slice(0, 56) || sessionId}`;
      channel = this.groupService.createChannel(workspace.id, {
        type: 'planner',
        title,
        plannerAgentId: safePlannerAgentId,
        defaultRoleId: safeDefaultRoleId,
        activeScenarioId: req.scenarioProfileId ?? null,
        isolationMode: effectiveIsolationMode,
      }) as PlannerChannel;
    }

    const extraNote = req.extraNote?.trim();
    const messageContent =
      extraNote && extraNote.length > 0
        ? `${briefing.markdown}\n\n---\n\n### 补充说明\n${extraNote}`
        : briefing.markdown;

    const triggerTurnLoop = req.autoSend !== false;
    const postRes = await this.groupService.postMessage(
      channel.id,
      {
        senderType: 'user',
        content: messageContent,
        triggerTurnLoop,
      },
      resolvedAgent !== null ? { roleId: resolvedAgent.id } : undefined,
    );

    return HandoffNativeSessionResponseSchema.parse({
      channel,
      message: postRes.message,
      briefing,
      runTriggered: postRes.triggeredTurnLoop,
    });
  }
}
