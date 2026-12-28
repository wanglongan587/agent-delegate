import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readDaemonInfo } from '../../config/daemon-info.js';
import { readDaemonToken } from '../../config/daemon-token.js';
import { resolveStatePaths } from '../../config/state-paths.js';
import { formatHostForUrl, resolveListenConfig } from '../../security/loopback.js';
import { probeDaemonHealth } from '../../config/daemon-http-client.js';
import { writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliCommandSpec, CliExecutionContext } from '../registry.js';

export interface BrowserLaunchCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsHide?: boolean;
}

export interface BrowserLaunchOptions {
  readonly isInteractive?: boolean;
}

function hostsCompatible(requestedHost: string, runningHost: string): boolean {
  if (requestedHost === runningHost) {
    return true;
  }
  if (requestedHost === 'localhost' && (runningHost === '127.0.0.1' || runningHost === '::1')) {
    return true;
  }
  return false;
}

function isNonEmptyEnv(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function joinTargetPlatformPath(baseDir: string, ...segments: string[]): string {
  const trimmed = baseDir.trim();
  // When running cross-platform tests on POSIX with a POSIX LOCALAPPDATA (e.g. /tmp/...),
  // preserve POSIX separators so fs.existsSync resolves the file on POSIX hosts too.
  if (trimmed.startsWith('/') && !trimmed.includes('\\')) {
    return path.posix.join(trimmed, ...segments);
  }
  return path.win32.join(trimmed, ...segments);
}

/**
 * Resolves the native desktop shell executable path when installed and desktop launch is permitted.
 * Respects `AGENT_DELEGATE_NO_BROWSER`, `CI`, `NODE_TEST_CONTEXT`, and explicit `BROWSER` overrides.
 */
export function resolveDesktopExecutablePath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (env['AGENT_DELEGATE_NO_BROWSER'] === '1' || env['AGENT_DELEGATE_NO_BROWSER'] === 'true') {
    return null;
  }
  if (isNonEmptyEnv(env['CI']) || isNonEmptyEnv(env['NODE_TEST_CONTEXT'])) {
    return null;
  }
  const customBrowser = env['BROWSER'];
  if (isNonEmptyEnv(customBrowser) && customBrowser.trim().toLowerCase() !== 'none') {
    return null;
  }

  const explicitBin = env['AGENT_DELEGATE_DESKTOP_BIN'];
  if (isNonEmptyEnv(explicitBin)) {
    const candidate = explicitBin.trim();
    return isExistingFile(candidate) ? candidate : null;
  }

  if (platform === 'win32') {
    const candidates: string[] = [];
    const localAppData = env['LOCALAPPDATA'];
    if (isNonEmptyEnv(localAppData)) {
      candidates.push(joinTargetPlatformPath(localAppData, 'agent-delegate', 'agent-delegate.exe'));
    }
    const programFiles = env['ProgramFiles'] ?? env['PROGRAMFILES'];
    if (isNonEmptyEnv(programFiles)) {
      candidates.push(joinTargetPlatformPath(programFiles, 'agent-delegate', 'agent-delegate.exe'));
    }
    for (const candidate of candidates) {
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

export function launchDesktopApp(
  executablePath: string,
  stateDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const childEnv: NodeJS.ProcessEnv =
      stateDir !== undefined
        ? { ...env, AGENT_DELEGATE_STATE_DIR: stateDir }
        : env;
    const child = spawn(executablePath, [], {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
      windowsHide: true,
    });
    child.on('error', () => {
      // Best-effort desktop launch; never fail or pollute stderr.
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a safe, shell-free cross-platform browser launch command for the given loopback UI URL.
 * Returns `null` in headless CI/SSH Linux environments, non-interactive piped stdout invocations
 * (e.g. `URL=$(agent-delegate ui)` or test harnesses), or when explicitly disabled via env,
 * unless the caller explicitly sets `BROWSER`.
 */
export function resolveBrowserLaunchCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  options: BrowserLaunchOptions = {},
): BrowserLaunchCommand | null {
  if (env['AGENT_DELEGATE_NO_BROWSER'] === '1' || env['AGENT_DELEGATE_NO_BROWSER'] === 'true') {
    return null;
  }

  const customBrowser = env['BROWSER'];
  if (isNonEmptyEnv(customBrowser) && customBrowser.trim().toLowerCase() !== 'none') {
    return {
      command: customBrowser.trim(),
      args: [url],
    };
  }

  if (options.isInteractive === false) {
    return null;
  }

  if (isNonEmptyEnv(env['CI']) || isNonEmptyEnv(env['NODE_TEST_CONTEXT'])) {
    return null;
  }

  if (platform === 'darwin') {
    return { command: 'open', args: [url] };
  }

  if (platform === 'win32') {
    // Use rundll32 url.dll,FileProtocolHandler so cmd.exe shell parsing is completely avoided.
    return {
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', url],
      windowsHide: true,
    };
  }

  // Linux / WSL / BSD: only auto-launch when a graphical session or WSL host interop is present.
  const isWsl = isNonEmptyEnv(env['WSL_DISTRO_NAME']) || isNonEmptyEnv(env['WSL_INTEROP']);
  if (isWsl) {
    return { command: 'cmd.exe', args: ['/c', 'start', '', url] };
  }

  const hasGraphicalSession =
    isNonEmptyEnv(env['DISPLAY']) || isNonEmptyEnv(env['WAYLAND_DISPLAY']);
  if (!hasGraphicalSession) {
    return null;
  }

  return { command: 'xdg-open', args: [url] };
}

export function launchBrowserUrl(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  options: BrowserLaunchOptions = {},
): boolean {
  const launch = resolveBrowserLaunchCommand(url, platform, env, options);
  if (launch === null) {
    return false;
  }
  try {
    const child = spawn(launch.command, [...launch.args], {
      detached: true,
      stdio: 'ignore',
      env,
      ...(launch.windowsHide ? { windowsHide: true } : {}),
    });
    child.on('error', () => {
      // Best-effort browser open; never fail or pollute stderr if opener binary is absent.
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function handleUiCommand(ctx: CliExecutionContext): Promise<number> {
  let tokenForRedaction: string | null = null;
  try {
    const hostOpt = ctx.options['host'] as string | undefined;
    const portOpt = ctx.options['port'] as number | undefined;
    const noOpen = ctx.options['no-open'] === true;
    const listenConfig =
      hostOpt !== undefined || portOpt !== undefined
        ? resolveListenConfig({ host: hostOpt, port: portOpt, env: ctx.env })
        : null;

    const paths = resolveStatePaths(ctx.global.stateDir, ctx.env);
    const info = readDaemonInfo(paths);
    if (info === null) {
      writeErrorLine(
        ctx.stderr,
        `Daemon is not running (missing ${paths.daemonInfoPath}).`,
      );
      return 1;
    }

    const token = readDaemonToken(paths);
    tokenForRedaction = token;
    if (token === null) {
      writeErrorLine(
        ctx.stderr,
        `Missing daemon authentication token at ${paths.tokenPath}.`,
      );
      return 1;
    }

    if (portOpt !== undefined && portOpt !== info.port) {
      writeErrorLine(
        ctx.stderr,
        `Daemon is running on port ${info.port} (pid=${info.pid}), which does not match requested --port ${portOpt}.`,
        token,
      );
      return 1;
    }

    if (
      hostOpt !== undefined &&
      listenConfig !== null &&
      !hostsCompatible(listenConfig.host, info.host)
    ) {
      writeErrorLine(
        ctx.stderr,
        `Daemon is running on host ${info.host} (pid=${info.pid}), which does not match requested --host ${listenConfig.host}.`,
        token,
      );
      return 1;
    }

    const probe = await probeDaemonHealth(info, token, 5000);
    if (!probe.ok) {
      writeErrorLine(
        ctx.stderr,
        `Daemon is not reachable at http://${formatHostForUrl(info.host)}:${info.port}: ${probe.message}`,
        token,
      );
      return 1;
    }
    if (probe.health.pid !== info.pid) {
      writeErrorLine(
        ctx.stderr,
        `Daemon PID mismatch (daemon.json pid=${info.pid}, /api/health pid=${probe.health.pid}).`,
        token,
      );
      return 1;
    }

    const url = `http://${formatHostForUrl(info.host)}:${info.port}/#token=${token}`;
    if (ctx.global.json) {
      writeJsonLine(ctx.stdout, {
        url,
        host: info.host,
        port: info.port,
        pid: info.pid,
      });
    } else {
      if (!noOpen) {
        const isInteractive = Boolean((ctx.stdout as { isTTY?: boolean }).isTTY);
        const desktopBin = isInteractive
          ? resolveDesktopExecutablePath(process.platform, ctx.env)
          : null;
        if (desktopBin !== null) {
          const hasCustomStateDir =
            ctx.global.stateDir !== undefined || isNonEmptyEnv(ctx.env['AGENT_DELEGATE_STATE_DIR']);
          launchDesktopApp(desktopBin, hasCustomStateDir ? paths.stateDir : undefined, ctx.env);
        } else {
          launchBrowserUrl(url, process.platform, ctx.env, { isInteractive });
        }
      }
      writeStreamSafe(ctx.stdout, `${url}\n`);
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(ctx.stderr, msg, tokenForRedaction);
    return 1;
  }
}

export const UI_COMMAND_SPEC: CliCommandSpec = {
  path: ['ui'],
  summary: 'Open and print the authenticated Web UI URL (#token= fragment) for the running daemon',
  usage: 'ui [--port <n>] [--host <addr>] [--no-open] [--json]',
  options: [
    {
      name: 'port',
      type: 'integer',
      min: 1,
      max: 65535,
      description: 'Verify that the running daemon is bound to this TCP port',
    },
    {
      name: 'host',
      type: 'string',
      description: 'Verify that the running daemon is bound to this loopback host (127.0.0.1, ::1, or localhost)',
    },
    {
      name: 'no-open',
      type: 'boolean',
      description: 'Print the authenticated Web UI URL without automatically launching a browser',
    },
  ],
  minPositionals: 0,
  maxPositionals: 0,
  handler: handleUiCommand,
};
