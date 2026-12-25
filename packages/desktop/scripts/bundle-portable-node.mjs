#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyDesktopManifest } from './verify-desktop-manifest.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DESKTOP_ROOT = path.resolve(SCRIPT_DIR, '..');
const FORBIDDEN_OPTIONAL_NATIVE_PACKAGES = new Set(['bufferutil', 'utf-8-validate']);

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function copyDereferencedTree(srcDir, destDir, options = {}) {
  const excludeNames = options.excludeNames ?? new Set();
  const excludeFilePredicate = options.excludeFilePredicate ?? null;
  const excludeDirPredicate = options.excludeDirPredicate ?? null;
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (excludeNames.has(entry.name)) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const realSrc = fs.realpathSync(srcPath);
    const stat = fs.statSync(realSrc);
    if (stat.isDirectory()) {
      if (excludeDirPredicate && excludeDirPredicate(entry.name, realSrc)) {
        continue;
      }
      copyDereferencedTree(realSrc, destPath, {
        excludeFilePredicate,
        excludeDirPredicate,
      });
    } else if (stat.isFile()) {
      if (excludeFilePredicate && excludeFilePredicate(entry.name, realSrc)) {
        continue;
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(realSrc, destPath);
    }
  }
}

function resolvePackageDir(pkgName, fromDir, stopRoot) {
  const segments = pkgName.split('/');
  let current = path.resolve(fromDir);
  const normalizedStop = path.resolve(stopRoot);

  while (true) {
    const candidate = path.join(current, 'node_modules', ...segments);
    const pkgJson = path.join(candidate, 'package.json');
    if (fs.existsSync(pkgJson)) {
      return fs.realpathSync(candidate);
    }
    if (current === normalizedStop) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return null;
}

function stageProductionDependencies(options) {
  const { daemonRoot, repoRoot, runtimeDaemonNodeModules, runtimeSharedDir } = options;
  const daemonPkg = readJson(path.join(daemonRoot, 'package.json'));
  const topLevelVersions = new Map();
  const visited = new Set();

  // Dereference @agent-delegate/contracts into daemon/node_modules/@agent-delegate/contracts
  // (in addition to runtime/packages/contracts) with zero symlinks.
  const stagedSharedInNm = path.join(runtimeDaemonNodeModules, '@agent-delegate', 'contracts');
  copyDereferencedTree(runtimeSharedDir, stagedSharedInNm);
  const sharedPkg = readJson(path.join(runtimeSharedDir, 'package.json'));
  topLevelVersions.set('@agent-delegate/contracts', sharedPkg.version ?? '0.1.0');

  const queue = [];
  for (const depName of Object.keys(daemonPkg.dependencies ?? {})) {
    if (depName === '@agent-delegate/contracts') {
      continue;
    }
    queue.push({
      depName,
      fromDir: daemonRoot,
      consumerNodeModulesDir: runtimeDaemonNodeModules,
    });
  }
  for (const depName of Object.keys(sharedPkg.dependencies ?? {})) {
    queue.push({
      depName,
      fromDir: path.join(repoRoot, 'packages', 'contracts'),
      consumerNodeModulesDir: runtimeDaemonNodeModules,
    });
  }

  while (queue.length > 0) {
    const item = queue.shift();
    if (FORBIDDEN_OPTIONAL_NATIVE_PACKAGES.has(item.depName)) {
      continue;
    }

    const resolvedDir = resolvePackageDir(item.depName, item.fromDir, repoRoot);
    if (resolvedDir === null) {
      throw new Error(
        `Unable to resolve runtime dependency "${item.depName}" from ${item.fromDir}`,
      );
    }

    const depPkg = readJson(path.join(resolvedDir, 'package.json'));
    const depVersion = String(depPkg.version ?? '0.0.0');
    const destSegments = item.depName.split('/');

    let destDir;
    const existingTopVersion = topLevelVersions.get(item.depName);
    if (existingTopVersion === undefined) {
      destDir = path.join(runtimeDaemonNodeModules, ...destSegments);
      topLevelVersions.set(item.depName, depVersion);
    } else if (existingTopVersion === depVersion) {
      const visitKey = `${resolvedDir}::top`;
      if (visited.has(visitKey)) {
        continue;
      }
      visited.add(visitKey);
      const topDestDir = path.join(runtimeDaemonNodeModules, ...destSegments);
      const childConsumerNm = path.join(topDestDir, 'node_modules');
      for (const childDep of Object.keys(depPkg.dependencies ?? {})) {
        queue.push({
          depName: childDep,
          fromDir: resolvedDir,
          consumerNodeModulesDir: childConsumerNm,
        });
      }
      continue;
    } else {
      destDir = path.join(item.consumerNodeModulesDir, ...destSegments);
    }

    const visitKey = `${resolvedDir}::${destDir}`;
    if (visited.has(visitKey)) {
      continue;
    }
    visited.add(visitKey);

    copyDereferencedTree(resolvedDir, destDir, {
      excludeNames: new Set(['node_modules']),
      excludeDirPredicate: (name) =>
        /^(?:test|tests|__tests__|fixtures|__fixtures__|test-harness)$/i.test(name),
      excludeFilePredicate: (name) =>
        /\.(?:map|tsbuildinfo)$/i.test(name) ||
        /\.(?:test|spec)\./i.test(name) ||
        /fixture|test-harness/i.test(name),
    });

    const childConsumerNm = path.join(destDir, 'node_modules');
    for (const childDep of Object.keys(depPkg.dependencies ?? {})) {
      queue.push({
        depName: childDep,
        fromDir: resolvedDir,
        consumerNodeModulesDir: childConsumerNm,
      });
    }
  }
}

function assertCleanRuntimeTree(runtimeDir) {
  const symlinks = [];
  const nodeBinaries = [];
  const bindingGyps = [];
  const testFiles = [];
  const fixtureFiles = [];
  const sourceMaps = [];
  let fileCount = 0;

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const lst = fs.lstatSync(fullPath);
      if (lst.isSymbolicLink()) {
        symlinks.push(fullPath);
        continue;
      }
      if (lst.isDirectory()) {
        if (/fixture|test-harness/i.test(entry.name)) {
          fixtureFiles.push(fullPath);
        }
        walk(fullPath);
      } else if (lst.isFile()) {
        fileCount += 1;
        const lowerName = entry.name.toLowerCase();
        if (lowerName.endsWith('.node')) {
          nodeBinaries.push(fullPath);
        } else if (lowerName === 'binding.gyp') {
          bindingGyps.push(fullPath);
        }
        if (/\.(?:test|spec)\./i.test(lowerName)) {
          testFiles.push(fullPath);
        }
        if (/fixture|test-harness/i.test(lowerName)) {
          fixtureFiles.push(fullPath);
        }
        if (lowerName.endsWith('.map') || lowerName.endsWith('.tsbuildinfo')) {
          sourceMaps.push(fullPath);
        }
      }
    }
  }

  walk(runtimeDir);
  assert.deepEqual(symlinks, [], `Staged runtime must not contain symlinks: ${symlinks.join(', ')}`);
  assert.deepEqual(
    nodeBinaries,
    [],
    `Staged runtime must not contain *.node native binaries: ${nodeBinaries.join(', ')}`,
  );
  assert.deepEqual(
    bindingGyps,
    [],
    `Staged runtime must not contain binding.gyp files: ${bindingGyps.join(', ')}`,
  );
  assert.deepEqual(
    testFiles,
    [],
    `Staged runtime must not contain *.test.* or *.spec.* files: ${testFiles.join(', ')}`,
  );
  assert.deepEqual(
    fixtureFiles,
    [],
    `Staged runtime must not contain *fixture* or *test-harness* files: ${fixtureFiles.join(', ')}`,
  );
  assert.deepEqual(
    sourceMaps,
    [],
    `Staged runtime must not contain *.map or *.tsbuildinfo files: ${sourceMaps.join(', ')}`,
  );
  return {
    fileCount,
    symlinks: symlinks.length,
    nodeBinaries: nodeBinaries.length,
    bindingGyps: bindingGyps.length,
    testFiles: testFiles.length,
    fixtureFiles: fixtureFiles.length,
    sourceMaps: sourceMaps.length,
  };
}

export function bundlePortableNode(options = {}) {
  const desktopRoot = path.resolve(options.desktopRoot ?? DEFAULT_DESKTOP_ROOT);
  const repoRoot = path.resolve(options.repoRoot ?? path.resolve(desktopRoot, '../..'));
  const stagingDir = path.resolve(options.stagingDir ?? path.join(desktopRoot, 'staging'));
  const runtimeDir = path.join(stagingDir, 'runtime');
  const nodeExePath = path.resolve(
    options.nodeExePath ?? process.env['PORTABLE_NODE_EXE'] ?? process.execPath,
  );

  verifyDesktopManifest({ desktopRoot, requireFrontendDist: true });

  assert.equal(
    fs.existsSync(nodeExePath) && fs.statSync(nodeExePath).isFile(),
    true,
    `Node executable not found at ${nodeExePath}`,
  );

  const sharedRoot = path.join(repoRoot, 'packages', 'contracts');
  const daemonRoot = path.join(repoRoot, 'packages', 'daemon');
  const webDistClientDir = path.join(repoRoot, 'packages', 'web', 'dist', 'client');

  assert.equal(
    fs.existsSync(path.join(sharedRoot, 'dist', 'index.js')),
    true,
    'packages/contracts/dist/index.js is missing; run build first',
  );
  assert.equal(
    fs.existsSync(path.join(daemonRoot, 'dist', 'cli', 'main.js')),
    true,
    'packages/daemon/dist/cli/main.js is missing; run build first',
  );
  assert.equal(
    fs.existsSync(path.join(daemonRoot, 'bin', 'agent-delegate.js')),
    true,
    'packages/daemon/bin/agent-delegate.js is missing',
  );
  assert.equal(
    fs.existsSync(path.join(webDistClientDir, 'index.html')),
    true,
    'packages/web/dist/client/index.html is missing; run web build first',
  );

  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.mkdirSync(runtimeDir, { recursive: true });

  // 1. Copy portable node.exe
  fs.copyFileSync(nodeExePath, path.join(runtimeDir, 'node.exe'));

  // 2. Stage packages/contracts/{package.json, dist/**}
  const runtimeSharedDir = path.join(runtimeDir, 'packages', 'contracts');
  fs.mkdirSync(runtimeSharedDir, { recursive: true });
  fs.copyFileSync(
    path.join(sharedRoot, 'package.json'),
    path.join(runtimeSharedDir, 'package.json'),
  );
  copyDereferencedTree(path.join(sharedRoot, 'dist'), path.join(runtimeSharedDir, 'dist'), {
    excludeFilePredicate: (name) => name.endsWith('.map') || name.endsWith('.tsbuildinfo'),
  });

  // 3. Stage packages/daemon/{package.json, bin/agent-delegate.js, dist/**}
  const runtimeDaemonDir = path.join(runtimeDir, 'packages', 'daemon');
  fs.mkdirSync(path.join(runtimeDaemonDir, 'bin'), { recursive: true });
  fs.copyFileSync(
    path.join(daemonRoot, 'package.json'),
    path.join(runtimeDaemonDir, 'package.json'),
  );
  fs.copyFileSync(
    path.join(daemonRoot, 'bin', 'agent-delegate.js'),
    path.join(runtimeDaemonDir, 'bin', 'agent-delegate.js'),
  );
  copyDereferencedTree(path.join(daemonRoot, 'dist'), path.join(runtimeDaemonDir, 'dist'), {
    excludeFilePredicate: (name) => name.endsWith('.map') || name.endsWith('.tsbuildinfo'),
  });

  // 4. Stage dereferenced production node_modules under packages/daemon/node_modules
  const runtimeDaemonNodeModules = path.join(runtimeDaemonDir, 'node_modules');
  fs.mkdirSync(runtimeDaemonNodeModules, { recursive: true });
  stageProductionDependencies({
    daemonRoot,
    repoRoot,
    runtimeDaemonNodeModules,
    runtimeSharedDir,
  });

  // 5. Stage only production SPA assets from packages/web/dist/client (index.html + assets/**, no sourcemaps/test emits)
  const runtimeWebDistDir = path.join(runtimeDir, 'packages', 'web', 'dist', 'client');
  fs.mkdirSync(runtimeWebDistDir, { recursive: true });
  fs.copyFileSync(
    path.join(webDistClientDir, 'index.html'),
    path.join(runtimeWebDistDir, 'index.html'),
  );
  const webAssetsSrcDir = path.join(webDistClientDir, 'assets');
  if (fs.existsSync(webAssetsSrcDir) && fs.statSync(webAssetsSrcDir).isDirectory()) {
    const webAssetsDestDir = path.join(runtimeWebDistDir, 'assets');
    fs.mkdirSync(webAssetsDestDir, { recursive: true });
    for (const entry of fs.readdirSync(webAssetsSrcDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.endsWith('.map')) {
        continue;
      }
      fs.copyFileSync(
        path.join(webAssetsSrcDir, entry.name),
        path.join(webAssetsDestDir, entry.name),
      );
    }
  }

  // 6. Verify zero symlinks, zero *.node, zero binding.gyp, and key entrypoints
  const treeMetrics = assertCleanRuntimeTree(runtimeDir);
  for (const requiredRel of [
    'node.exe',
    'packages/contracts/package.json',
    'packages/contracts/dist/index.js',
    'packages/daemon/package.json',
    'packages/daemon/bin/agent-delegate.js',
    'packages/daemon/dist/cli/main.js',
    'packages/daemon/node_modules/@agent-delegate/contracts/package.json',
    'packages/daemon/node_modules/@decimalturn/toml-patch/package.json',
    'packages/daemon/node_modules/@modelcontextprotocol/sdk/package.json',
    'packages/daemon/node_modules/jsonc-parser/package.json',
    'packages/daemon/node_modules/ws/package.json',
    'packages/daemon/node_modules/zod/package.json',
    'packages/web/dist/client/index.html',
  ]) {
    assert.equal(
      fs.existsSync(path.join(runtimeDir, requiredRel)),
      true,
      `Missing staged runtime file: ${requiredRel}`,
    );
  }

  return {
    runtimeDir,
    fileCount: treeMetrics.fileCount,
    symlinks: treeMetrics.symlinks,
    nodeBinaries: treeMetrics.nodeBinaries,
    bindingGyps: treeMetrics.bindingGyps,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = bundlePortableNode();
  process.stdout.write(
    `Staged portable Node runtime at ${result.runtimeDir} (${result.fileCount} files, ${result.symlinks} symlinks, ${result.nodeBinaries} *.node, ${result.bindingGyps} binding.gyp)\n`,
  );
}
