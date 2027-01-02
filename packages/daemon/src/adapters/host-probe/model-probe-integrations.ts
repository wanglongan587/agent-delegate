import os from 'node:os';
import path from 'node:path';
import type { ReadonlyEngineProbe } from '@agent-delegate/contracts';
import { runProbeCommand } from '../../config/probe-runner.js';
import {
  firstNonEmptyLine,
  isExistingFile,
  isExistingPath,
  type ProbeResolvedPaths,
  readNonEmptyEnv,
  resolveExecutableLocation,
} from './model-probe-parsers.js';

export async function probeCursorIntegration(params: {
  readonly paths: ProbeResolvedPaths;
  readonly probedAt: string;
  readonly probeTimeoutMs: number;
  readonly platform: NodeJS.Platform;
  readonly signal: AbortSignal;
}): Promise<ReadonlyEngineProbe> {
  const { paths, probedAt, probeTimeoutMs, platform, signal } = params;
  const configPath = path.join(paths.home, '.cursor', 'mcp.json');
  const configExists = isExistingFile(configPath);
  const dbPath =
    platform === 'win32'
      ? path.join(paths.appDataDir, 'Cursor', 'User', 'globalStorage', 'state.vscdb')
      : path.join(paths.xdgConfigHome, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  const dbExists = isExistingFile(dbPath);

  const binary = readNonEmptyEnv(paths.env, 'AGENT_DELEGATE_CURSOR_BIN') ?? 'cursor';
  const res = await runProbeCommand({
    binary,
    args: ['--version'],
    env: paths.env,
    cwd: os.tmpdir(),
    timeoutMs: probeTimeoutMs,
    signal,
  });
  const binaryAvailable = res.ok;
  const executablePath = binaryAvailable
    ? resolveExecutableLocation(binary, paths.env, platform)
    : null;
  const version = binaryAvailable ? firstNonEmptyLine(res.stdout) : null;
  const detected = configExists || dbExists || binaryAvailable;
  const error =
    !res.ok && res.code !== 'ENOENT' && !detected
      ? (res.error ?? `Probe failed (${res.code})`)
      : null;

  return {
    source: 'cursor',
    displayName: 'Cursor IDE',
    executable: false,
    detected,
    version,
    binaryAvailable,
    executablePath,
    configPath,
    configExists,
    dbPath,
    dbExists,
    probedAt,
    error,
  };
}

export async function probeAntigravityIntegration(params: {
  readonly paths: ProbeResolvedPaths;
  readonly probedAt: string;
  readonly probeTimeoutMs: number;
  readonly platform: NodeJS.Platform;
  readonly signal: AbortSignal;
}): Promise<ReadonlyEngineProbe> {
  const { paths, probedAt, probeTimeoutMs, platform, signal } = params;
  const configPath = path.join(paths.home, '.gemini', 'config', 'mcp_config.json');
  const configExists = isExistingFile(configPath);
  const dbPath = path.join(paths.home, '.gemini', 'antigravity');
  const dbExists = isExistingPath(dbPath);

  const explicitBin = readNonEmptyEnv(paths.env, 'AGENT_DELEGATE_AGY_BIN');
  const winExeCandidate = path.join(
    paths.localAppDataDir,
    'Programs',
    'antigravity',
    'Antigravity.exe',
  );
  const agentApiCandidate =
    platform === 'win32'
      ? path.join(paths.home, '.gemini', 'antigravity', 'bin', 'agentapi.bat')
      : path.join(paths.home, '.gemini', 'antigravity', 'bin', 'agentapi');
  const localInstalledPath =
    explicitBin === undefined
      ? isExistingFile(winExeCandidate)
        ? winExeCandidate
        : isExistingFile(agentApiCandidate)
          ? agentApiCandidate
          : null
      : null;

  const binary = explicitBin ?? 'agy';
  const res = await runProbeCommand({
    binary,
    args: ['--version'],
    env: paths.env,
    cwd: os.tmpdir(),
    timeoutMs: probeTimeoutMs,
    signal,
  });
  const binaryAvailable = res.ok || localInstalledPath !== null;
  const executablePath = res.ok
    ? resolveExecutableLocation(binary, paths.env, platform)
    : localInstalledPath;
  const version = res.ok ? firstNonEmptyLine(res.stdout) : null;
  const detected = configExists || dbExists || binaryAvailable;
  const error =
    !res.ok && res.code !== 'ENOENT' && !detected
      ? (res.error ?? `Probe failed (${res.code})`)
      : null;

  return {
    source: 'antigravity',
    displayName: 'Google Antigravity',
    executable: false,
    detected,
    version,
    binaryAvailable,
    executablePath,
    configPath,
    configExists,
    dbPath,
    dbExists,
    probedAt,
    error,
  };
}
