import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyDesktopManifest } from './verify-desktop-manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const capabilitiesPath = path.join(desktopRoot, 'src-tauri/capabilities/default.json');

describe('Desktop native folder picker capability contract', () => {
  it('enables dialog:default on the main window and passes manifest verification', () => {
    const manifest = verifyDesktopManifest({ desktopRoot, requireFrontendDist: false });
    assert.ok(manifest, 'verifyDesktopManifest must succeed for the desktop package');

    const capability = JSON.parse(fs.readFileSync(capabilitiesPath, 'utf8'));
    assert.equal(capability.identifier, 'default');
    assert.ok(
      Array.isArray(capability.windows) && capability.windows.includes('main'),
      'default capability must target the main window',
    );
    assert.ok(
      Array.isArray(capability.permissions) && capability.permissions.includes('dialog:default'),
      'default capability must include dialog:default for the native folder picker',
    );
  });
});
