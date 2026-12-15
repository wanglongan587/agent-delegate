import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const commandsRsPath = path.resolve(__dirname, '../src-tauri/src/commands.rs');

describe('Track 3 (T3-2): Tauri native folder picker parent-window ownership', () => {
  it('binds pick_local_folder dialog to the calling WebviewWindow via set_parent(&window)', () => {
    const src = fs.readFileSync(commandsRsPath, 'utf8');
    const fnMatch = /pub\s+async\s+fn\s+pick_local_folder[\s\S]*?\n\}/m.exec(src);
    assert.ok(fnMatch, 'pick_local_folder command must exist in commands.rs');
    const fnBody = fnMatch[0];
    assert.match(
      fnBody,
      /window\s*:\s*tauri::WebviewWindow/,
      'pick_local_folder must receive calling tauri::WebviewWindow',
    );
    assert.match(
      fnBody,
      /\.set_parent\s*\(\s*&window\s*\)/,
      'pick_local_folder must call .set_parent(&window) so Windows #32770 folder dialog stays modal above the main window',
    );
  });
});
