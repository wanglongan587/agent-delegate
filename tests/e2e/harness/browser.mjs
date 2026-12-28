// Shared Playwright loading/launch helpers for wave2 browser E2E scripts.
// Extracted from browser-smoke.mjs conventions (system npx cache / global installs / fallback browsers).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function findSystemPlaywrightEntry() {
  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const npxCacheDir = path.join(localAppData, 'npm-cache', '_npx');
    if (fs.existsSync(npxCacheDir)) {
      try {
        for (const ent of fs.readdirSync(npxCacheDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          candidates.push(
            path.join(npxCacheDir, ent.name, 'node_modules', 'playwright', 'index.mjs'),
          );
          candidates.push(
            path.join(npxCacheDir, ent.name, 'node_modules', 'playwright-core', 'index.mjs'),
          );
        }
      } catch {
        // Ignore unreadable npx cache.
      }
    }
  }
  const appData = process.env.APPDATA;
  if (appData) {
    candidates.push(path.join(appData, 'npm', 'node_modules', 'playwright', 'index.mjs'));
    candidates.push(path.join(appData, 'npm', 'node_modules', 'playwright-core', 'index.mjs'));
  }
  for (const sysRoot of ['/usr/local/lib/node_modules', '/usr/lib/node_modules']) {
    candidates.push(path.join(sysRoot, 'playwright', 'index.mjs'));
    candidates.push(path.join(sysRoot, 'playwright-core', 'index.mjs'));
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return cand;
    }
  }
  return null;
}

export async function loadPlaywright() {
  const explicitPath = process.env.PLAYWRIGHT_MODULE_PATH;
  if (explicitPath && explicitPath.trim().length > 0) {
    const resolved = path.resolve(explicitPath);
    const mod = await import(pathToFileURL(resolved).href);
    return mod.default ?? mod;
  }
  for (const pkg of ['playwright', 'playwright-core']) {
    try {
      const mod = await import(pkg);
      return mod.default ?? mod;
    } catch {
      // Try next candidate.
    }
  }
  const sysEntry = findSystemPlaywrightEntry();
  if (sysEntry !== null) {
    const mod = await import(pathToFileURL(sysEntry).href);
    return mod.default ?? mod;
  }
  throw new Error(
    'Unable to locate playwright or playwright-core. Set PLAYWRIGHT_MODULE_PATH or install playwright.',
  );
}

function resolveFallbackBrowserExecutable() {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function launchChromium() {
  const { chromium } = await loadPlaywright();
  const opts = { headless: true };
  const explicitExec = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (explicitExec && explicitExec.trim().length > 0 && fs.existsSync(explicitExec)) {
    opts.executablePath = explicitExec.trim();
  }
  try {
    return await chromium.launch(opts);
  } catch (firstErr) {
    const fallbackExec = !opts.executablePath ? resolveFallbackBrowserExecutable() : null;
    if (fallbackExec !== null) {
      return await chromium.launch({ headless: true, executablePath: fallbackExec });
    }
    throw firstErr;
  }
}
