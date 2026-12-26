import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface AntigravityCompanionDetection {
  readonly detected: boolean;
  readonly ideExecutablePath: string | null;
  readonly agentApiPath: string | null;
}

export interface AntigravityCompanionHandoffInput {
  readonly cwd: string;
  readonly channelTitle: string;
  readonly roleDisplayName: string;
  readonly prompt: string;
  readonly userHomeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly launchProcess?: (cmd: string, args: readonly string[], cwd: string) => Promise<void>;
}

export interface AntigravityCompanionHandoffResult {
  readonly handedOff: boolean;
  readonly binaryPath: string | null;
  readonly method: 'agentapi' | 'ide_window' | 'unavailable';
  readonly briefMarkdown: string;
  readonly reason: string;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function detectAntigravityCompanion(opts?: {
  readonly userHomeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): AntigravityCompanionDetection {
  const env = opts?.env ?? process.env;
  const home = opts?.userHomeDir ?? os.homedir();
  const platform = opts?.platform ?? process.platform;
  const localAppData =
    env['LOCALAPPDATA']?.trim() || path.join(home, 'AppData', 'Local');

  const explicitAgentApi = env['AGENT_DELEGATE_ANTIGRAVITY_AGENTAPI_BIN']?.trim();
  const defaultAgentApi =
    platform === 'win32'
      ? path.join(home, '.gemini', 'antigravity', 'bin', 'agentapi.bat')
      : path.join(home, '.gemini', 'antigravity', 'bin', 'agentapi');
  const agentApiPath =
    explicitAgentApi && isExistingFile(explicitAgentApi)
      ? explicitAgentApi
      : isExistingFile(defaultAgentApi)
        ? defaultAgentApi
        : null;

  const explicitIde = env['AGENT_DELEGATE_AGY_BIN']?.trim();
  const defaultWinIde = path.join(
    localAppData,
    'Programs',
    'antigravity',
    'Antigravity.exe',
  );
  const ideExecutablePath =
    explicitIde && isExistingFile(explicitIde)
      ? explicitIde
      : platform === 'win32' && isExistingFile(defaultWinIde)
        ? defaultWinIde
        : null;

  return {
    detected: agentApiPath !== null || ideExecutablePath !== null,
    ideExecutablePath,
    agentApiPath,
  };
}

export function buildAntigravityFrontendBrief(input: {
  readonly cwd: string;
  readonly channelTitle: string;
  readonly roleDisplayName: string;
  readonly prompt: string;
}): string {
  return [
    `# Antigravity 伴生前端任务书`,
    ``,
    `- **委派角色**: ${input.roleDisplayName}`,
    `- **来源线程**: ${input.channelTitle}`,
    `- **目标工作目录**: \`${input.cwd}\``,
    ``,
    `## 任务要求`,
    input.prompt.trim(),
    ``,
    `## 工程与审阅协同说明`,
    `- 请直接在上述目标工作目录内完成修改。`,
    `- 修改完成后，回到 Agent-Delegate 审阅工作树 Diff 并可触发独立代码审核。`,
  ].join('\n');
}

export function sanitizeForCmdBatArg(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/[&|<>^%!"()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

function resolveAgentApiBatDirectTarget(batPath: string): {
  readonly exePath: string;
  readonly prefixArgs: readonly string[];
} | null {
  try {
    const raw = fs.readFileSync(batPath, 'utf8');
    const match = /"([^"\r\n]+\.exe)"\s+agentapi\s+%\*/i.exec(raw);
    if (match?.[1] !== undefined && isExistingFile(match[1])) {
      return { exePath: match[1], prefixArgs: ['agentapi'] };
    }
  } catch {
    // Fall back to cmd.exe wrapper execution.
  }
  return null;
}

function writeBriefTempFile(briefMarkdown: string): string | null {
  try {
    const dir = path.join(os.tmpdir(), 'agent-delegate-antigravity-briefs');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, `brief-${Date.now()}-${process.pid}.md`);
    fs.writeFileSync(filePath, briefMarkdown, { encoding: 'utf8', mode: 0o600 });
    return filePath;
  } catch {
    return null;
  }
}

async function defaultLaunchCommand(
  cmd: string,
  args: readonly string[],
  cwd: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const lower = cmd.toLowerCase();
  if (lower.endsWith('agentapi.bat') || lower.endsWith('agentapi')) {
    if (platform === 'win32' && lower.endsWith('.bat')) {
      const direct = resolveAgentApiBatDirectTarget(cmd);
      if (direct !== null) {
        await execFileAsync(direct.exePath, [...direct.prefixArgs, ...args], {
          cwd,
          timeout: 15_000,
          windowsHide: true,
        });
        return;
      }
      const comspec = process.env['ComSpec'] || 'cmd.exe';
      const safeArgs = args.map((a) => sanitizeForCmdBatArg(a));
      await execFileAsync(comspec, ['/d', '/s', '/c', cmd, ...safeArgs], {
        cwd,
        timeout: 15_000,
        windowsHide: true,
      });
    } else {
      await execFileAsync(cmd, [...args], { cwd, timeout: 15_000 });
    }
    return;
  }

  // Launch desktop IDE window detached so the daemon never blocks on GUI exit.
  const child = spawn(cmd, [...args], {
    cwd,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
}

export async function handoffToAntigravityCompanion(
  input: AntigravityCompanionHandoffInput,
): Promise<AntigravityCompanionHandoffResult> {
  const briefMarkdown = buildAntigravityFrontendBrief(input);
  const platform = input.platform ?? process.platform;
  const detected = detectAntigravityCompanion({
    ...(input.userHomeDir !== undefined ? { userHomeDir: input.userHomeDir } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
    platform,
  });

  if (!detected.detected) {
    return {
      handedOff: false,
      binaryPath: null,
      method: 'unavailable',
      briefMarkdown,
      reason: '未检测到本机 Antigravity IDE 或 agentapi，自动回退至无头 CLI 执行',
    };
  }

  const launcher =
    input.launchProcess ??
    ((cmd: string, args: readonly string[], cwd: string) =>
      defaultLaunchCommand(cmd, args, cwd, platform));

  try {
    if (detected.ideExecutablePath !== null) {
      await launcher(detected.ideExecutablePath, [input.cwd], input.cwd);
    }
    if (detected.agentApiPath !== null) {
      const briefFile = writeBriefTempFile(briefMarkdown);
      const safeTitle = sanitizeForCmdBatArg(
        `${input.roleDisplayName} - ${input.channelTitle}`,
      ).slice(0, 120);
      const safePromptBody = sanitizeForCmdBatArg(input.prompt);
      const cliPrompt =
        briefFile !== null
          ? `Read task brief at ${briefFile} and work in ${sanitizeForCmdBatArg(input.cwd)}: ${safePromptBody}`
          : safePromptBody;
      // Verified against real `agentapi new-conversation --help`:
      // Usage: agentapi new-conversation [--model=...] [--title=<title>] [--profile=...] <prompt>
      await launcher(
        detected.agentApiPath,
        [
          'new-conversation',
          ...(safeTitle.length > 0 ? [`--title=${safeTitle}`] : []),
          cliPrompt,
        ],
        input.cwd,
      );
      return {
        handedOff: true,
        binaryPath: detected.agentApiPath,
        method: 'agentapi',
        briefMarkdown,
        reason: `已通过本机 Antigravity companion (${path.basename(detected.agentApiPath)}) 移交前端任务`,
      };
    }
    return {
      handedOff: true,
      binaryPath: detected.ideExecutablePath,
      method: 'ide_window',
      briefMarkdown,
      reason: `已在目标工作目录唤起本机 Antigravity IDE 窗口`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      handedOff: false,
      binaryPath: detected.agentApiPath ?? detected.ideExecutablePath,
      method: 'unavailable',
      briefMarkdown,
      reason: `唤起 Antigravity IDE 伴生移交失败（${msg}），自动回退至无头 CLI 执行`,
    };
  }
}
