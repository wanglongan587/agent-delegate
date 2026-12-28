import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundlePortableNode } from './bundle-portable-node.mjs';
import { BRAND_COLORS, ICON_SIZES, generateIcons, renderIconRgba } from './generate-icons.mjs';
import {
  EXPECTED_ICO_SIZES,
  parseIcoDirectory,
  verifyDesktopManifest,
} from './verify-desktop-manifest.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '../..');

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

describe('packages/desktop manifest & portable node staging', () => {
  it('validates the real packages/desktop manifest, capabilities, icons, and zero npm dependencies', () => {
    const webDistExists = fs.existsSync(
      path.join(REPO_ROOT, 'packages/web/dist/client/index.html'),
    );
    const result = verifyDesktopManifest({
      desktopRoot: DESKTOP_ROOT,
      requireFrontendDist: webDistExists,
    });
    assert.equal(result.desktopRoot, DESKTOP_ROOT);
  });

  it('rejects local command permissions in capabilities/default.json and bundle.resources in tauri.conf.json', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-desktop-manifest-'));
    try {
      const tmpWeb = path.join(tmpRoot, 'packages/web/dist/client');
      const tmpDesktop = path.join(tmpRoot, 'packages/desktop');
      fs.mkdirSync(tmpWeb, { recursive: true });
      fs.mkdirSync(tmpDesktop, { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, 'packages/web/package.json'),
        '{"name":"@agent-delegate/web"}',
      );
      fs.writeFileSync(path.join(tmpWeb, 'index.html'), '<!doctype html><html></html>');

      fs.copyFileSync(
        path.join(DESKTOP_ROOT, 'package.json'),
        path.join(tmpDesktop, 'package.json'),
      );
      fs.mkdirSync(path.join(tmpDesktop, 'src-tauri/src'), { recursive: true });
      fs.mkdirSync(path.join(tmpDesktop, 'src-tauri/capabilities'), { recursive: true });
      copyDirSync(
        path.join(DESKTOP_ROOT, 'src-tauri/icons'),
        path.join(tmpDesktop, 'src-tauri/icons'),
      );
      fs.copyFileSync(
        path.join(DESKTOP_ROOT, 'src-tauri/Cargo.toml'),
        path.join(tmpDesktop, 'src-tauri/Cargo.toml'),
      );
      fs.copyFileSync(
        path.join(DESKTOP_ROOT, 'src-tauri/build.rs'),
        path.join(tmpDesktop, 'src-tauri/build.rs'),
      );
      for (const f of [
        'main.rs',
        'lib.rs',
        'daemon_manager.rs',
        'instance_lock.rs',
        'window_focus.rs',
        'spawn_paths.rs',
        'process_lifecycle.rs',
        'tray.rs',
        'commands.rs',
      ]) {
        fs.copyFileSync(
          path.join(DESKTOP_ROOT, 'src-tauri/src', f),
          path.join(tmpDesktop, 'src-tauri/src', f),
        );
      }
      fs.copyFileSync(
        path.join(DESKTOP_ROOT, 'src-tauri/tauri.conf.json'),
        path.join(tmpDesktop, 'src-tauri/tauri.conf.json'),
      );
      fs.copyFileSync(
        path.join(DESKTOP_ROOT, 'src-tauri/tauri.bundle.conf.json'),
        path.join(tmpDesktop, 'src-tauri/tauri.bundle.conf.json'),
      );

      // Invalid capability containing a custom Rust command name
      fs.writeFileSync(
        path.join(tmpDesktop, 'src-tauri/capabilities/default.json'),
        JSON.stringify({
          identifier: 'default',
          windows: ['main'],
          permissions: ['core:default', 'dialog:default', 'get_daemon_connection'],
        }),
      );
      assert.throws(() => {
        verifyDesktopManifest({ desktopRoot: tmpDesktop, requireFrontendDist: true });
      });

      // Restore valid capability, then inject disallowed bundle.resources into tauri.conf.json
      fs.copyFileSync(
        path.join(DESKTOP_ROOT, 'src-tauri/capabilities/default.json'),
        path.join(tmpDesktop, 'src-tauri/capabilities/default.json'),
      );
      const tauriConf = JSON.parse(
        fs.readFileSync(path.join(tmpDesktop, 'src-tauri/tauri.conf.json'), 'utf8'),
      );
      tauriConf.bundle.resources = { '../staging/runtime': 'runtime' };
      fs.writeFileSync(
        path.join(tmpDesktop, 'src-tauri/tauri.conf.json'),
        JSON.stringify(tauriConf, null, 2),
      );
      assert.throws(() => {
        verifyDesktopManifest({ desktopRoot: tmpDesktop, requireFrontendDist: true });
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('generates the Delegate Seal palette, full Windows ICO ladder, and dedicated tray master', () => {
    const tmpIcons = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-desktop-icons-'));
    try {
      const out = generateIcons(tmpIcons);
      assert.deepEqual(out.files, [
        '32x32.png',
        '128x128.png',
        'icon.png',
        'icon.ico',
        'tray.png',
        'tray.rgba',
      ]);
      assert.deepEqual(out.icoSizes, [...EXPECTED_ICO_SIZES]);
      assert.deepEqual([...ICON_SIZES], [...EXPECTED_ICO_SIZES]);

      for (const file of out.files) {
        const stat = fs.statSync(path.join(tmpIcons, file));
        assert.ok(stat.size > 100, `Expected non-empty icon ${file}`);
      }
      assert.equal(fs.statSync(path.join(tmpIcons, 'tray.rgba')).size, 32 * 32 * 4);

      const icoEntries = parseIcoDirectory(path.join(tmpIcons, 'icon.ico'));
      assert.deepEqual(
        icoEntries.map((entry) => entry.width).sort((a, b) => a - b),
        [...EXPECTED_ICO_SIZES],
      );

      // Resting assets use Presence v6 ink/paper only; amber/verify blue/cobalt are absent.
      for (const size of ICON_SIZES) {
        const rgba = renderIconRgba(size);
        const pixelCount = size * size;
        let opaque = 0;
        let cobaltLike = 0;
        for (let i = 0; i < pixelCount; i += 1) {
          const r = rgba[i * 4];
          const g = rgba[i * 4 + 1];
          const b = rgba[i * 4 + 2];
          const a = rgba[i * 4 + 3];
          if (a < 128) continue;
          opaque += 1;
          if (b > 180 && b - r > 80) cobaltLike += 1;
        }
        assert.ok(opaque > pixelCount * 0.7, `Expected filled tile at ${size}px`);
        assert.equal(cobaltLike, 0, `Unexpected cobalt/blue accent at ${size}px`);
      }

      // The micro cut (<=24) must be a genuinely different optical master, not the
      // canonical two-piece glyph merely scaled down.
      assert.notDeepEqual(renderIconRgba(16), renderIconRgba(16, { micro: false }));
      assert.ok(
        BRAND_COLORS.ink[0] < BRAND_COLORS.rim[0] && BRAND_COLORS.rim[0] < BRAND_COLORS.paper[0],
        'Expected ink < rim < paper luminance hierarchy',
      );

      // Committed icon assets must be byte-identical to fresh generator output.
      const committedDir = path.join(DESKTOP_ROOT, 'src-tauri', 'icons');
      for (const file of out.files) {
        assert.deepEqual(
          fs.readFileSync(path.join(tmpIcons, file)),
          fs.readFileSync(path.join(committedDir, file)),
          `Committed ${file} is stale; run node packages/desktop/scripts/generate-icons.mjs`,
        );
      }
    } finally {
      fs.rmSync(tmpIcons, { recursive: true, force: true });
    }
  });

  it('stages portable Node runtime layout cleanly with zero symlinks and zero native addons', () => {
    const tmpStaging = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-desktop-staging-'));
    try {
      const sharedReady = fs.existsSync(path.join(REPO_ROOT, 'packages/contracts/dist/index.js'));
      const daemonReady = fs.existsSync(path.join(REPO_ROOT, 'packages/daemon/dist/cli/main.js'));
      const webReady = fs.existsSync(path.join(REPO_ROOT, 'packages/web/dist/client/index.html'));

      if (sharedReady && daemonReady && webReady) {
        const staged = bundlePortableNode({
          desktopRoot: DESKTOP_ROOT,
          repoRoot: REPO_ROOT,
          stagingDir: tmpStaging,
          nodeExePath: process.execPath,
        });
        assert.ok(staged.fileCount > 10);

        // Verify staged web client excludes test emits (.d.ts) and sourcemaps (.map)
        const stagedWebFiles = [];
        const walkWeb = (dir) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) walkWeb(p);
            else if (entry.isFile()) stagedWebFiles.push(entry.name);
          }
        };
        walkWeb(path.join(staged.runtimeDir, 'packages/web/dist/client'));
        assert.ok(
          stagedWebFiles.includes('index.html'),
          'staged web client must include index.html',
        );
        assert.equal(
          stagedWebFiles.some((f) => f.endsWith('.d.ts') || f.endsWith('.map')),
          false,
          `staged web client must not include .d.ts or .map files, found: ${stagedWebFiles.join(', ')}`,
        );

        // Verify staged ESM dependencies resolve from staged daemon directory without symlinks
        // and retired zombie dependencies (ADR 0014) are absent from the staged runtime tree.
        const stagedDaemonDir = path.join(staged.runtimeDir, 'packages/daemon');
        assert.equal(
          fs.existsSync(path.join(stagedDaemonDir, 'node_modules/jsonc-parser')),
          false,
          'retired zombie dep jsonc-parser must not be staged',
        );
        assert.equal(
          fs.existsSync(path.join(stagedDaemonDir, 'node_modules/@decimalturn/toml-patch')),
          false,
          'retired zombie dep @decimalturn/toml-patch must not be staged',
        );
        execFileSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            "import '@agent-delegate/contracts'; import 'ws'; import 'zod'; import '@modelcontextprotocol/sdk/server/mcp.js';",
          ],
          { cwd: stagedDaemonDir, stdio: 'pipe' },
        );
      } else {
        // Synthetic monorepo fallback when run standalone before `pnpm -r build`
        const synRoot = path.join(tmpStaging, 'repo');
        const synDesktop = path.join(synRoot, 'packages/desktop');
        const synShared = path.join(synRoot, 'packages/contracts');
        const synDaemon = path.join(synRoot, 'packages/daemon');
        const synWebDist = path.join(synRoot, 'packages/web/dist/client');

        fs.mkdirSync(path.join(synShared, 'dist'), { recursive: true });
        fs.writeFileSync(
          path.join(synShared, 'package.json'),
          JSON.stringify({
            name: '@agent-delegate/contracts',
            version: '0.1.0',
            type: 'module',
            main: './dist/index.js',
            dependencies: { zod: '1.0.0' },
          }),
        );
        fs.writeFileSync(path.join(synShared, 'dist/index.js'), 'export const OK = true;\n');

        fs.mkdirSync(path.join(synDaemon, 'bin'), { recursive: true });
        fs.mkdirSync(path.join(synDaemon, 'dist/cli'), { recursive: true });
        fs.writeFileSync(
          path.join(synDaemon, 'package.json'),
          JSON.stringify({
            name: '@agent-delegate/daemon',
            version: '0.1.0',
            type: 'module',
            dependencies: {
              '@agent-delegate/contracts': 'workspace:*',
              '@modelcontextprotocol/sdk': '1.0.0',
              ws: '1.0.0',
              zod: '1.0.0',
            },
          }),
        );
        fs.writeFileSync(path.join(synDaemon, 'bin/agent-delegate.js'), 'export {};\n');
        fs.writeFileSync(path.join(synDaemon, 'dist/cli/main.js'), 'export function runCli() {}\n');

        for (const dep of ['@modelcontextprotocol/sdk', 'ws', 'zod']) {
          const depDir = path.join(synDaemon, 'node_modules', ...dep.split('/'));
          fs.mkdirSync(depDir, { recursive: true });
          fs.writeFileSync(
            path.join(depDir, 'package.json'),
            JSON.stringify({ name: dep, version: '1.0.0', main: './index.js' }),
          );
          fs.writeFileSync(path.join(depDir, 'index.js'), 'export {};\n');
        }
        const sharedZodDir = path.join(synShared, 'node_modules', 'zod');
        fs.mkdirSync(sharedZodDir, { recursive: true });
        fs.writeFileSync(
          path.join(sharedZodDir, 'package.json'),
          JSON.stringify({ name: 'zod', version: '1.0.0', main: './index.js' }),
        );
        fs.writeFileSync(path.join(sharedZodDir, 'index.js'), 'export {};\n');

        fs.mkdirSync(synWebDist, { recursive: true });
        fs.writeFileSync(
          path.join(synRoot, 'packages/web/package.json'),
          '{"name":"@agent-delegate/web"}',
        );
        fs.writeFileSync(path.join(synWebDist, 'index.html'), '<!doctype html><html></html>');

        fs.mkdirSync(path.join(synDesktop, 'src-tauri/src'), { recursive: true });
        fs.mkdirSync(path.join(synDesktop, 'src-tauri/capabilities'), { recursive: true });
        copyDirSync(
          path.join(DESKTOP_ROOT, 'src-tauri/icons'),
          path.join(synDesktop, 'src-tauri/icons'),
        );
        for (const f of [
          'package.json',
          'src-tauri/Cargo.toml',
          'src-tauri/build.rs',
          'src-tauri/tauri.conf.json',
          'src-tauri/tauri.bundle.conf.json',
          'src-tauri/capabilities/default.json',
          'src-tauri/src/main.rs',
          'src-tauri/src/lib.rs',
          'src-tauri/src/daemon_manager.rs',
          'src-tauri/src/instance_lock.rs',
          'src-tauri/src/window_focus.rs',
          'src-tauri/src/spawn_paths.rs',
          'src-tauri/src/process_lifecycle.rs',
          'src-tauri/src/tray.rs',
          'src-tauri/src/commands.rs',
        ]) {
          fs.copyFileSync(path.join(DESKTOP_ROOT, f), path.join(synDesktop, f));
        }

        const staged = bundlePortableNode({
          desktopRoot: synDesktop,
          repoRoot: synRoot,
          stagingDir: path.join(tmpStaging, 'out'),
          nodeExePath: process.execPath,
        });
        assert.ok(staged.fileCount >= 10);
      }

      // Hard-assertion check: any *.test.* or *fixture* leaked into dist/ must fail staging immediately.
      const leakRoot = path.join(tmpStaging, 'leak-repo');
      const leakDesktop = path.join(leakRoot, 'packages/desktop');
      const leakShared = path.join(leakRoot, 'packages/contracts');
      const leakDaemon = path.join(leakRoot, 'packages/daemon');
      const leakWebDist = path.join(leakRoot, 'packages/web/dist/client');

      fs.mkdirSync(path.join(leakShared, 'dist'), { recursive: true });
      fs.writeFileSync(
        path.join(leakShared, 'package.json'),
        JSON.stringify({
          name: '@agent-delegate/contracts',
          version: '0.1.0',
          type: 'module',
          main: './dist/index.js',
          dependencies: { zod: '1.0.0' },
        }),
      );
      fs.writeFileSync(path.join(leakShared, 'dist/index.js'), 'export const OK = true;\n');

      fs.mkdirSync(path.join(leakDaemon, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(leakDaemon, 'dist/cli'), { recursive: true });
      fs.writeFileSync(
        path.join(leakDaemon, 'package.json'),
        JSON.stringify({
          name: '@agent-delegate/daemon',
          version: '0.1.0',
          type: 'module',
          dependencies: {
            '@agent-delegate/contracts': 'workspace:*',
            '@modelcontextprotocol/sdk': '1.0.0',
            ws: '1.0.0',
            zod: '1.0.0',
          },
        }),
      );
      fs.writeFileSync(path.join(leakDaemon, 'bin/agent-delegate.js'), 'export {};\n');
      fs.writeFileSync(path.join(leakDaemon, 'dist/cli/main.js'), 'export function runCli() {}\n');
      fs.writeFileSync(path.join(leakDaemon, 'dist/leaked.test.js'), 'export {};\n');

      for (const dep of ['@modelcontextprotocol/sdk', 'ws', 'zod']) {
        const depDir = path.join(leakDaemon, 'node_modules', ...dep.split('/'));
        fs.mkdirSync(depDir, { recursive: true });
        fs.writeFileSync(
          path.join(depDir, 'package.json'),
          JSON.stringify({ name: dep, version: '1.0.0', main: './index.js' }),
        );
        fs.writeFileSync(path.join(depDir, 'index.js'), 'export {};\n');
      }
      const leakSharedZod = path.join(leakShared, 'node_modules', 'zod');
      fs.mkdirSync(leakSharedZod, { recursive: true });
      fs.writeFileSync(
        path.join(leakSharedZod, 'package.json'),
        JSON.stringify({ name: 'zod', version: '1.0.0', main: './index.js' }),
      );
      fs.writeFileSync(path.join(leakSharedZod, 'index.js'), 'export {};\n');

      fs.mkdirSync(leakWebDist, { recursive: true });
      fs.writeFileSync(
        path.join(leakRoot, 'packages/web/package.json'),
        '{"name":"@agent-delegate/web"}',
      );
      fs.writeFileSync(path.join(leakWebDist, 'index.html'), '<!doctype html><html></html>');

      fs.mkdirSync(path.join(leakDesktop, 'src-tauri/src'), { recursive: true });
      fs.mkdirSync(path.join(leakDesktop, 'src-tauri/capabilities'), { recursive: true });
      copyDirSync(
        path.join(DESKTOP_ROOT, 'src-tauri/icons'),
        path.join(leakDesktop, 'src-tauri/icons'),
      );
      for (const f of [
        'package.json',
        'src-tauri/Cargo.toml',
        'src-tauri/build.rs',
        'src-tauri/tauri.conf.json',
        'src-tauri/tauri.bundle.conf.json',
        'src-tauri/capabilities/default.json',
        'src-tauri/src/main.rs',
        'src-tauri/src/lib.rs',
        'src-tauri/src/daemon_manager.rs',
        'src-tauri/src/instance_lock.rs',
        'src-tauri/src/window_focus.rs',
        'src-tauri/src/spawn_paths.rs',
        'src-tauri/src/process_lifecycle.rs',
        'src-tauri/src/tray.rs',
        'src-tauri/src/commands.rs',
      ]) {
        fs.copyFileSync(path.join(DESKTOP_ROOT, f), path.join(leakDesktop, f));
      }

      assert.throws(
        () =>
          bundlePortableNode({
            desktopRoot: leakDesktop,
            repoRoot: leakRoot,
            stagingDir: path.join(tmpStaging, 'leak-out'),
            nodeExePath: process.execPath,
          }),
        /Staged runtime must not contain \*\.test\.\*/,
      );

      fs.rmSync(path.join(leakDaemon, 'dist/leaked.test.js'));
      fs.writeFileSync(path.join(leakDaemon, 'dist/m3-test-fixture.js'), 'export {};\n');
      assert.throws(
        () =>
          bundlePortableNode({
            desktopRoot: leakDesktop,
            repoRoot: leakRoot,
            stagingDir: path.join(tmpStaging, 'leak-out-2'),
            nodeExePath: process.execPath,
          }),
        /Staged runtime must not contain \*fixture\*/,
      );
    } finally {
      fs.rmSync(tmpStaging, { recursive: true, force: true });
    }
  });
});
