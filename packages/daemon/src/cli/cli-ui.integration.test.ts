import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeDaemonInfo } from '../config/daemon-info.js';
import { initializeStateRoot, isPosixPlatform } from '../config/index.js';
import { makeIsolatedEnv, type IsolatedEnv } from '@agent-delegate/test-kit';
import { M5_CLI_COMMANDS } from './commands/client-commands.js';
import { resolveBrowserLaunchCommand, resolveDesktopExecutablePath } from './commands/ui.js';
import { runCli } from './main.js';
import {
  startDaemonRuntime,
  type RunningDaemonHandle,
} from '../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../composition/create-daemon-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(THIS_DIR, '../../bin/agent-delegate.js');

async function runCliInMemory(argv: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  const stdoutStream = new PassThrough();
  const stderrStream = new PassThrough();
  let stdout = '';
  let stderr = '';
  stdoutStream.on('data', (c: Buffer) => {
    stdout += c.toString('utf8');
  });
  stderrStream.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
  });
  const code = await runCli(argv, {
    stdout: stdoutStream,
    stderr: stderrStream,
    env,
    binPath: BIN_PATH,
    extraCommands: M5_CLI_COMMANDS,
  });
  return { code, stdout, stderr };
}

function runBinAsync(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

describe('W2-M6 agent-delegate ui CLI Command Suite', () => {
  it('verifies commands/ui.js and commands/m5.js remain 100% free of node:sqlite imports', () => {
    const uiModulePath = path.resolve(THIS_DIR, './commands/ui.js');
    const m5ModulePath = path.resolve(THIS_DIR, './commands/client-commands.js');
    const hookProbe = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import { registerHooks } from 'node:module';
        registerHooks({
          resolve(specifier, ctx, nextResolve) {
            if (specifier === 'node:sqlite' || specifier === 'sqlite') {
              throw new Error('FORBIDDEN_SQLITE_IMPORT:' + specifier);
            }
            return nextResolve(specifier, ctx);
          },
        });
        await import(${JSON.stringify(pathToFileURL(uiModulePath).href)});
        await import(${JSON.stringify(pathToFileURL(m5ModulePath).href)});
        console.log('UI_SQLITE_FREE_OK');
        `,
      ],
      { encoding: 'utf8', timeout: 20_000 },
    );
    assert.equal(hookProbe.status, 0, hookProbe.stderr);
    assert.equal(hookProbe.stdout.trim(), 'UI_SQLITE_FREE_OK');
    assert.equal(Buffer.byteLength(hookProbe.stderr, 'utf8'), 0);
  });

  it('prints #token= fragment URL (never ?token=) for running daemon and supports --json and bin execution', async () => {
    const iso = makeIsolatedEnv('ad-m6-ui-');
    const handle = await startM5Daemon(iso);
    try {
      const expectedUrl = `http://127.0.0.1:${handle.address.port}/#token=${handle.daemonToken}`;

      // 1. Human output via in-memory CLI
      const human = await runCliInMemory(['ui', '--state-dir', handle.paths.stateDir], iso.env);
      assert.equal(human.code, 0, human.stderr);
      assert.equal(human.stderr, '');
      assert.equal(human.stdout.trim(), expectedUrl);
      assert.equal(human.stdout.includes('?token='), false);

      // 2. JSON output
      const jsonRes = await runCliInMemory(
        ['ui', '--state-dir', handle.paths.stateDir, '--json'],
        iso.env,
      );
      assert.equal(jsonRes.code, 0, jsonRes.stderr);
      assert.equal(jsonRes.stderr, '');
      const parsed = JSON.parse(jsonRes.stdout) as {
        url: string;
        host: string;
        port: number;
        pid: number;
      };
      assert.equal(parsed.url, expectedUrl);
      assert.equal(parsed.url.includes('?token='), false);
      assert.equal(parsed.host, handle.daemonInfo.host);
      assert.equal(parsed.port, handle.daemonInfo.port);
      assert.equal(parsed.pid, handle.daemonInfo.pid);

      // 3. Matching --port and --host localhost succeed
      const matchRes = await runCliInMemory(
        [
          'ui',
          '--state-dir',
          handle.paths.stateDir,
          '--port',
          String(handle.address.port),
          '--host',
          'localhost',
        ],
        iso.env,
      );
      assert.equal(matchRes.code, 0, matchRes.stderr);
      assert.equal(matchRes.stdout.trim(), expectedUrl);

      // 4. Real binary invocation emits 0 bytes on stderr (async spawn so in-process server stays responsive)
      const binRes = await runBinAsync(['ui', '--state-dir', handle.paths.stateDir], iso.env);
      assert.equal(binRes.status, 0, binRes.stderr);
      assert.equal(Buffer.byteLength(binRes.stderr, 'utf8'), 0);
      assert.equal(binRes.stdout.trim(), expectedUrl);

      // 5. Port mismatch -> exit 1 with redacted stderr
      const wrongPort = handle.address.port === 65535 ? 65534 : handle.address.port + 1;
      const portMismatch = await runCliInMemory(
        ['ui', '--state-dir', handle.paths.stateDir, '--port', String(wrongPort)],
        iso.env,
      );
      assert.equal(portMismatch.code, 1);
      assert.match(portMismatch.stderr, /does not match requested --port/);
      assert.equal(portMismatch.stderr.includes(handle.daemonToken), false);

      // 6. Host mismatch -> exit 1 with redacted stderr
      const hostMismatch = await runCliInMemory(
        ['ui', '--state-dir', handle.paths.stateDir, '--host', '::1'],
        iso.env,
      );
      assert.equal(hostMismatch.code, 1);
      assert.match(hostMismatch.stderr, /does not match requested --host/);
      assert.equal(hostMismatch.stderr.includes(handle.daemonToken), false);
    } finally {
      await handle.shutdown();
      fs.rmSync(iso.tmp, { recursive: true, force: true });
    }
  });

  it('returns clear non-zero exit when daemon is stopped or unreachable, and rejects invalid --port', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m6-ui-stop-'));
    try {
      // Missing daemon.json
      const stopped = await runCliInMemory(['ui', '--state-dir', tmpDir]);
      assert.equal(stopped.code, 1);
      assert.match(stopped.stderr, /Daemon is not running/);

      // Usage error on --port 0
      const badPort = await runCliInMemory(['ui', '--state-dir', tmpDir, '--port', '0']);
      assert.equal(badPort.code, 2);

      // Stale daemon.json pointing to an unreachable port
      const { paths, daemonToken } = initializeStateRoot(tmpDir);
      writeDaemonInfo(paths, {
        pid: process.pid,
        host: '127.0.0.1',
        port: 59999,
        startedAt: new Date().toISOString(),
        version: '0.1.0',
      });
      const unreachable = await runCliInMemory(['ui', '--state-dir', tmpDir]);
      assert.equal(unreachable.code, 1);
      assert.match(unreachable.stderr, /not reachable/i);
      assert.equal(unreachable.stderr.includes(daemonToken), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves cross-platform browser launch commands safely and respects --no-open / --json', async () => {
    const sampleUrl = 'http://127.0.0.1:4123/#token=tok_abc';

    assert.deepEqual(resolveBrowserLaunchCommand(sampleUrl, 'darwin', {}), {
      command: 'open',
      args: [sampleUrl],
    });
    assert.deepEqual(resolveBrowserLaunchCommand(sampleUrl, 'win32', {}), {
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', sampleUrl],
      windowsHide: true,
    });
    assert.deepEqual(resolveBrowserLaunchCommand(sampleUrl, 'linux', { DISPLAY: ':0' }), {
      command: 'xdg-open',
      args: [sampleUrl],
    });
    assert.deepEqual(
      resolveBrowserLaunchCommand(sampleUrl, 'linux', { WAYLAND_DISPLAY: 'wayland-0' }),
      {
        command: 'xdg-open',
        args: [sampleUrl],
      },
    );
    assert.deepEqual(
      resolveBrowserLaunchCommand(sampleUrl, 'linux', { WSL_DISTRO_NAME: 'Ubuntu' }),
      {
        command: 'cmd.exe',
        args: ['/c', 'start', '', sampleUrl],
      },
    );
    assert.equal(resolveBrowserLaunchCommand(sampleUrl, 'linux', {}), null);
    assert.equal(
      resolveBrowserLaunchCommand(sampleUrl, 'linux', { DISPLAY: ':99' }, { isInteractive: false }),
      null,
    );
    assert.equal(
      resolveBrowserLaunchCommand(sampleUrl, 'darwin', { CI: 'true' }, { isInteractive: true }),
      null,
    );
    assert.equal(
      resolveBrowserLaunchCommand(sampleUrl, 'darwin', { AGENT_DELEGATE_NO_BROWSER: '1' }),
      null,
    );
    assert.deepEqual(
      resolveBrowserLaunchCommand(
        sampleUrl,
        'linux',
        { BROWSER: '/usr/bin/custom-browser' },
        { isInteractive: false },
      ),
      { command: '/usr/bin/custom-browser', args: [sampleUrl] },
    );

    // Real invocation with a fake BROWSER script verifying default open vs --no-open vs --json
    const iso = makeIsolatedEnv('ad-m6-ui-open-');
    const handle = await startM5Daemon(iso);
    const captureFile = path.join(iso.tmp, 'opened-urls.log');
    const fakeBrowserPath = path.join(iso.tmp, 'fake-browser.sh');
    if (isPosixPlatform()) {
      const tmpCapture = `${captureFile}.tmp`;
      fs.writeFileSync(
        fakeBrowserPath,
        `#!/bin/sh\nprintf '%s\\n' "$1" > ${JSON.stringify(tmpCapture)} && mv ${JSON.stringify(tmpCapture)} ${JSON.stringify(captureFile)}\n`,
        { mode: 0o755 },
      );
    }

    const browserEnv: NodeJS.ProcessEnv = {
      ...iso.env,
      ...(isPosixPlatform() ? { BROWSER: fakeBrowserPath } : { AGENT_DELEGATE_NO_BROWSER: '1' }),
    };

    try {
      const expectedUrl = `http://127.0.0.1:${handle.address.port}/#token=${handle.daemonToken}`;

      // 1. --no-open must NOT invoke BROWSER
      const noOpenRes = await runCliInMemory(
        ['ui', '--state-dir', handle.paths.stateDir, '--no-open'],
        browserEnv,
      );
      assert.equal(noOpenRes.code, 0, noOpenRes.stderr);
      assert.equal(noOpenRes.stderr, '');
      assert.equal(noOpenRes.stdout.trim(), expectedUrl);
      assert.equal(fs.existsSync(captureFile), false);

      // 2. --json must NOT invoke BROWSER
      const jsonRes = await runCliInMemory(
        ['ui', '--state-dir', handle.paths.stateDir, '--json'],
        browserEnv,
      );
      assert.equal(jsonRes.code, 0, jsonRes.stderr);
      assert.equal(jsonRes.stderr, '');
      assert.equal(JSON.parse(jsonRes.stdout).url, expectedUrl);
      assert.equal(fs.existsSync(captureFile), false);

      // 3. Default `ui` invokes BROWSER with exact #token= URL on POSIX (and prints cleanly on win32)
      const defaultRes = await runCliInMemory(
        ['ui', '--state-dir', handle.paths.stateDir],
        browserEnv,
      );
      assert.equal(defaultRes.code, 0, defaultRes.stderr);
      assert.equal(defaultRes.stderr, '');
      assert.equal(defaultRes.stdout.trim(), expectedUrl);

      if (isPosixPlatform()) {
        // Wait briefly for detached script to atomically write URL to captureFile
        const deadline = Date.now() + 3000;
        let captured = '';
        while (Date.now() < deadline) {
          if (fs.existsSync(captureFile)) {
            captured = fs.readFileSync(captureFile, 'utf8').trim();
            if (captured.length > 0) {
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(
          fs.existsSync(captureFile),
          true,
          'Expected default ui command to launch BROWSER',
        );
        assert.equal(captured, expectedUrl);
      }

      // 4. Desktop binary resolution respects CI / NODE_TEST_CONTEXT / NO_BROWSER / BROWSER and resolves AGENT_DELEGATE_DESKTOP_BIN
      const fakeDesktopBin = path.join(iso.tmp, 'fake-desktop-bin');
      fs.writeFileSync(fakeDesktopBin, 'stub', 'utf8');
      assert.equal(
        resolveDesktopExecutablePath('win32', { AGENT_DELEGATE_DESKTOP_BIN: fakeDesktopBin }),
        fakeDesktopBin,
      );
      assert.equal(
        resolveDesktopExecutablePath('win32', {
          AGENT_DELEGATE_DESKTOP_BIN: fakeDesktopBin,
          CI: 'true',
        }),
        null,
      );
      assert.equal(
        resolveDesktopExecutablePath('win32', {
          AGENT_DELEGATE_DESKTOP_BIN: fakeDesktopBin,
          NODE_TEST_CONTEXT: 'child-v8',
        }),
        null,
      );
      assert.equal(
        resolveDesktopExecutablePath('win32', {
          AGENT_DELEGATE_DESKTOP_BIN: fakeDesktopBin,
          AGENT_DELEGATE_NO_BROWSER: '1',
        }),
        null,
      );
      assert.equal(
        resolveDesktopExecutablePath('win32', {
          AGENT_DELEGATE_DESKTOP_BIN: fakeDesktopBin,
          BROWSER: '/usr/bin/firefox',
        }),
        null,
      );
      assert.equal(
        resolveDesktopExecutablePath('win32', {
          AGENT_DELEGATE_DESKTOP_BIN: path.join(iso.tmp, 'missing-bin'),
        }),
        null,
      );

      // Standard win32 install path detection via LOCALAPPDATA (including POSIX-style paths in Linux CI)
      const fakeLocalAppData = path.join(iso.tmp, 'local-app-data');
      const winExeDir = path.join(fakeLocalAppData, 'agent-delegate');
      fs.mkdirSync(winExeDir, { recursive: true });
      const winExePath = path.join(winExeDir, 'agent-delegate.exe');
      fs.writeFileSync(winExePath, 'exe-stub', 'utf8');
      assert.equal(
        resolveDesktopExecutablePath('win32', { LOCALAPPDATA: fakeLocalAppData }),
        winExePath,
      );
      if (isPosixPlatform()) {
        assert.equal(
          resolveDesktopExecutablePath('win32', {
            LOCALAPPDATA: fakeLocalAppData.split(path.sep).join('/'),
          }),
          winExePath,
        );
      }
      assert.equal(resolveDesktopExecutablePath('linux', { LOCALAPPDATA: fakeLocalAppData }), null);
    } finally {
      await handle.shutdown();
      fs.rmSync(iso.tmp, { recursive: true, force: true });
    }
  });
});
