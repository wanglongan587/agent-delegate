#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DESKTOP_ROOT = path.resolve(SCRIPT_DIR, '..');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TRAY_SIZE = 32;

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function validateRgbaPng(filePath, minSize, exactSize = null) {
  assert.equal(fs.existsSync(filePath), true, `Missing PNG icon: ${filePath}`);
  const buf = fs.readFileSync(filePath);
  assert.equal(
    buf.subarray(0, 8).equals(PNG_SIGNATURE),
    true,
    `Invalid PNG signature: ${filePath}`,
  );
  const chunkType = buf.subarray(12, 16).toString('ascii');
  assert.equal(chunkType, 'IHDR', `First PNG chunk must be IHDR: ${filePath}`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  assert.equal(bitDepth, 8, `Expected 8-bit PNG depth in ${filePath}, got ${bitDepth}`);
  assert.equal(colorType, 6, `Expected RGBA (colorType 6) PNG in ${filePath}, got ${colorType}`);
  if (exactSize !== null) {
    assert.equal(width, exactSize, `Expected width ${exactSize} in ${filePath}, got ${width}`);
    assert.equal(height, exactSize, `Expected height ${exactSize} in ${filePath}, got ${height}`);
  } else {
    assert.ok(
      width >= minSize && height >= minSize,
      `Icon ${filePath} too small: ${width}x${height}`,
    );
  }
}

export const EXPECTED_ICO_SIZES = Object.freeze([16, 20, 24, 32, 40, 48, 64, 128, 256]);

export function parseIcoDirectory(filePath) {
  assert.equal(fs.existsSync(filePath), true, `Missing ICO icon: ${filePath}`);
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= 22, `Invalid ICO file size: ${filePath}`);
  assert.equal(buf.readUInt16LE(0), 0, `ICO reserved header must be 0: ${filePath}`);
  assert.equal(buf.readUInt16LE(2), 1, `ICO type must be 1: ${filePath}`);
  const count = buf.readUInt16LE(4);
  assert.ok(count >= 1, `ICO must contain at least 1 image: ${filePath}`);
  assert.ok(6 + count * 16 <= buf.length, `ICO directory truncated: ${filePath}`);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const base = 6 + i * 16;
    const width = buf[base] === 0 ? 256 : buf[base];
    const height = buf[base + 1] === 0 ? 256 : buf[base + 1];
    const bitsPerPixel = buf.readUInt16LE(base + 6);
    const byteLength = buf.readUInt32LE(base + 8);
    const offset = buf.readUInt32LE(base + 12);
    assert.equal(width, height, `ICO entry must be square: ${filePath}`);
    assert.equal(bitsPerPixel, 32, `ICO entry must be 32-bit: ${filePath}`);
    assert.ok(offset + byteLength <= buf.length, `ICO entry exceeds file bounds: ${filePath}`);
    const payload = buf.subarray(offset, offset + byteLength);
    const isPng = payload.length >= 8 && payload.subarray(0, 8).equals(PNG_SIGNATURE);
    if (width === 256) {
      assert.equal(isPng, true, `256px ICO entry must be PNG-compressed: ${filePath}`);
    } else {
      assert.equal(isPng, false, `${width}px ICO entry must be a 32-bit DIB: ${filePath}`);
      assert.ok(payload.length >= 40, `DIB payload truncated: ${filePath}`);
      assert.equal(payload.readUInt32LE(0), 40, `DIB header must be BITMAPINFOHEADER: ${filePath}`);
      assert.equal(payload.readInt32LE(4), width, `DIB width mismatch: ${filePath}`);
      assert.equal(payload.readInt32LE(8), height * 2, `DIB height mismatch: ${filePath}`);
    }
    entries.push({ width, height, bitsPerPixel, byteLength, offset });
  }
  return entries;
}

function validateIco(filePath) {
  const entries = parseIcoDirectory(filePath);
  const sizes = entries.map((entry) => entry.width).sort((a, b) => a - b);
  assert.deepEqual(sizes, EXPECTED_ICO_SIZES);
}

export function verifyDesktopManifest(options = {}) {
  const desktopRoot = path.resolve(options.desktopRoot ?? DEFAULT_DESKTOP_ROOT);
  const requireFrontendDist = options.requireFrontendDist ?? false;
  const srcTauriDir = path.join(desktopRoot, 'src-tauri');

  // 1. Validate packages/desktop/package.json (zero native-addon deps)
  const pkgPath = path.join(desktopRoot, 'package.json');
  assert.equal(fs.existsSync(pkgPath), true, `Missing package.json: ${pkgPath}`);
  const pkg = readJson(pkgPath);
  assert.equal(pkg.name, '@agent-delegate/desktop');
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], 'desktop dependencies must be empty');
  assert.deepEqual(
    Object.keys(pkg.devDependencies ?? {}),
    [],
    'desktop devDependencies must be empty',
  );
  assert.deepEqual(
    Object.keys(pkg.optionalDependencies ?? {}),
    [],
    'desktop optionalDependencies must be empty',
  );

  // 2. Validate Cargo.toml & Rust entrypoints
  const cargoPath = path.join(srcTauriDir, 'Cargo.toml');
  assert.equal(fs.existsSync(cargoPath), true, `Missing Cargo.toml: ${cargoPath}`);
  const cargoToml = fs.readFileSync(cargoPath, 'utf8');
  assert.match(cargoToml, /name\s*=\s*"agent-delegate-desktop"/);
  assert.match(cargoToml, /name\s*=\s*"agent_delegate_desktop_lib"/);
  assert.match(cargoToml, /tauri-plugin-dialog\s*=/);

  for (const relSrc of [
    'build.rs',
    'src/main.rs',
    'src/lib.rs',
    'src/daemon_manager.rs',
    'src/instance_lock.rs',
    'src/window_focus.rs',
    'src/spawn_paths.rs',
    'src/process_lifecycle.rs',
    'src/tray.rs',
    'src/commands.rs',
  ]) {
    const absSrc = path.join(srcTauriDir, relSrc);
    assert.equal(fs.existsSync(absSrc), true, `Missing Tauri source file: ${absSrc}`);
  }

  // 3. Validate tauri.conf.json (must NOT require staging/runtime for cargo check)
  const tauriConfPath = path.join(srcTauriDir, 'tauri.conf.json');
  assert.equal(fs.existsSync(tauriConfPath), true, `Missing tauri.conf.json: ${tauriConfPath}`);
  const tauriConf = readJson(tauriConfPath);
  assert.equal(tauriConf.productName, 'Agent Delegate');
  assert.equal(tauriConf.identifier, 'dev.agentdelegate.workbench');
  assert.equal(tauriConf.build?.frontendDist, '../../web/dist/client');

  const mainWin = tauriConf.app?.windows?.[0];
  assert.ok(mainWin, 'tauri.conf.json must define app.windows[0]');
  assert.equal(mainWin.label, 'main');
  assert.equal(mainWin.width, 1440);
  assert.equal(mainWin.height, 900);
  assert.equal(mainWin.minWidth, 768);
  assert.equal(mainWin.minHeight, 640);
  assert.equal(mainWin.theme, null);

  assert.equal(
    tauriConf.bundle?.resources,
    undefined,
    'tauri.conf.json must not define bundle.resources (use tauri.bundle.conf.json for packaging)',
  );

  const expectedIcons = [
    'icons/32x32.png',
    'icons/128x128.png',
    'icons/icon.png',
    'icons/icon.ico',
  ];
  assert.deepEqual(tauriConf.bundle?.icon, expectedIcons);
  assert.equal(
    tauriConf.bundle?.windows?.nsis?.installerIcon,
    'icons/icon.ico',
    'NSIS installer must use the branded icon.ico',
  );
  assert.equal(
    tauriConf.bundle?.windows?.nsis?.uninstallerIcon,
    'icons/icon.ico',
    'NSIS uninstaller must use the branded icon.ico',
  );

  // 4. Validate tauri.bundle.conf.json
  const bundleConfPath = path.join(srcTauriDir, 'tauri.bundle.conf.json');
  assert.equal(
    fs.existsSync(bundleConfPath),
    true,
    `Missing tauri.bundle.conf.json: ${bundleConfPath}`,
  );
  const bundleConf = readJson(bundleConfPath);
  assert.equal(bundleConf.bundle?.resources?.['../staging/runtime'], 'runtime');

  // 5. Validate capabilities/default.json (strictly core:default and dialog:default only)
  const capPath = path.join(srcTauriDir, 'capabilities/default.json');
  assert.equal(fs.existsSync(capPath), true, `Missing capabilities/default.json: ${capPath}`);
  const cap = readJson(capPath);
  assert.equal(cap.identifier, 'default');
  assert.deepEqual(cap.windows, ['main']);
  assert.deepEqual(cap.permissions, ['core:default', 'dialog:default']);

  // 6. Validate generated icons (full Windows ladder + dedicated tray master)
  validateRgbaPng(path.join(srcTauriDir, 'icons/32x32.png'), 32, 32);
  validateRgbaPng(path.join(srcTauriDir, 'icons/128x128.png'), 128, 128);
  validateRgbaPng(path.join(srcTauriDir, 'icons/icon.png'), 256, 256);
  validateIco(path.join(srcTauriDir, 'icons/icon.ico'));
  validateRgbaPng(path.join(srcTauriDir, 'icons/tray.png'), TRAY_SIZE, TRAY_SIZE);
  const trayRgbaPath = path.join(srcTauriDir, 'icons/tray.rgba');
  assert.equal(fs.existsSync(trayRgbaPath), true, `Missing tray RGBA payload: ${trayRgbaPath}`);
  const trayRgba = fs.readFileSync(trayRgbaPath);
  assert.equal(
    trayRgba.length,
    TRAY_SIZE * TRAY_SIZE * 4,
    `tray.rgba must be ${TRAY_SIZE}x${TRAY_SIZE} RGBA`,
  );
  assert.ok(
    trayRgba.some((byte) => byte !== 0),
    'tray.rgba must not be empty',
  );

  // 7. Validate frontendDist path & contents when built/required
  const frontendDistDir = path.resolve(srcTauriDir, tauriConf.build.frontendDist);
  const webPkgDir = path.resolve(frontendDistDir, '../..');
  assert.equal(
    fs.existsSync(path.join(webPkgDir, 'package.json')),
    true,
    `Expected @agent-delegate/web package at ${webPkgDir}`,
  );

  const frontendDistExists = fs.existsSync(frontendDistDir);
  if (requireFrontendDist) {
    assert.equal(frontendDistExists, true, `Missing built frontendDist at ${frontendDistDir}`);
  }
  if (frontendDistExists) {
    assert.equal(
      fs.existsSync(path.join(frontendDistDir, 'index.html')),
      true,
      `Missing index.html inside frontendDist at ${frontendDistDir}`,
    );
  }

  return {
    desktopRoot,
    frontendDistDir,
    frontendDistExists,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const requireFrontendDist = process.argv.includes('--require-frontend-dist');
  const result = verifyDesktopManifest({ requireFrontendDist });
  process.stdout.write(
    `Verified desktop manifest (${result.desktopRoot}, frontendDistExists=${result.frontendDistExists})\n`,
  );
}
