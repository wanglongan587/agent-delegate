#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
const DEFAULT_BASELINE_PATH = path.join(SCRIPT_DIR, 'unused-exports-baseline.json');

const EXCLUDED_DIRS = new Set([
  'dist',
  'dist-test',
  'node_modules',
  'target',
  'staging',
  '.git',
]);

function isPublicEntrypoint(relPath) {
  if (/^packages\/[^/]+\/src\/index\.tsx?$/.test(relPath)) return true;
  if (relPath === 'packages/daemon/src/cli/main.ts') return true;
  if (relPath === 'packages/web/src/client/main.tsx') return true;
  if (/^packages\/web\/src\/client\/features\/[^/]+\/index\.tsx?$/.test(relPath)) return true;
  return false;
}

function isTestOrFixtureFile(relPath) {
  if (/^packages\/test-kit\//.test(relPath)) return true;
  if (/^tests\//.test(relPath)) return true;
  if (/\.(?:test|spec)\.[^/]+$/i.test(relPath)) return true;
  if (/test-fixture|test-harness/i.test(relPath)) return true;
  return false;
}

export function extractBarePackageName(specifier) {
  if (!specifier || typeof specifier !== 'string') return null;
  if (
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('#') ||
    specifier.startsWith('node:') ||
    /^[a-z][a-z0-9+.-]*:/i.test(specifier)
  ) {
    return null;
  }
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    if (parts.length < 2 || !parts[0] || !parts[1]) return null;
    return `${parts[0]}/${parts[1]}`;
  }
  return specifier.split('/')[0] || null;
}

function getProdPackageDir(relPath) {
  const match = /^packages\/([^/]+)\/(.+)$/.exec(relPath);
  if (!match) return null;
  const [, pkgDir, subPath] = match;
  if (!/^(?:src|bin)\//.test(subPath)) return null;
  if (/\.(?:test|spec)\.[^/]+$/i.test(subPath)) return null;
  if (/(?:^|\/)(?:__tests__|__mocks__)\//i.test(subPath)) return null;
  if (pkgDir !== 'test-kit') {
    if (/(?:^|\/)(?:tests?|fixtures?)\//i.test(subPath)) return null;
    if (/test-fixture|test-harness/i.test(subPath)) return null;
  }
  return pkgDir;
}

function collectSourceFiles(repoRoot) {
  const results = [];
  for (const top of ['packages', 'tests', 'scripts', 'tooling']) {
    const dir = path.join(repoRoot, top);
    if (!fs.existsSync(dir)) continue;

    function walk(cur) {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          if (EXCLUDED_DIRS.has(ent.name)) continue;
          walk(full);
        } else if (ent.isFile()) {
          if (ent.name.endsWith('.d.ts')) continue;
          const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
          if (/\.(?:ts|tsx|mts|mjs)$/.test(ent.name) || /^packages\/[^/]+\/bin\/.+\.js$/.test(rel)) {
            results.push(rel);
          }
        }
      }
    }
    walk(dir);
  }
  return results.sort();
}

function buildWorkspacePackageEntryMap(repoRoot) {
  const map = new Map();
  const pkgsDir = path.join(repoRoot, 'packages');
  if (!fs.existsSync(pkgsDir)) return map;
  for (const ent of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const pkgJsonPath = path.join(pkgsDir, ent.name, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    for (const candidate of [`packages/${ent.name}/src/index.ts`, `packages/${ent.name}/src/index.tsx`]) {
      if (fs.existsSync(path.join(repoRoot, candidate))) {
        if (typeof pkg.name === 'string') {
          map.set(pkg.name, candidate);
        }
        break;
      }
    }
  }
  return map;
}

function resolveImportTarget(fromRelPath, specifier, fileSet, pkgEntryMap) {
  if (!specifier) return null;
  if (pkgEntryMap.has(specifier)) {
    return pkgEntryMap.get(specifier) ?? null;
  }
  if (!specifier.startsWith('.')) return null;

  const fromDir = path.posix.dirname(fromRelPath);
  const rawBase = path.posix.normalize(path.posix.join(fromDir, specifier));
  const stripped = rawBase.replace(/\.(?:[cm]?js|jsx|ts|tsx)$/i, '');

  const candidates = [
    rawBase,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.mjs`,
    `${rawBase}/index.ts`,
    `${rawBase}/index.tsx`,
    `${stripped}/index.ts`,
    `${stripped}/index.tsx`,
  ];
  for (const cand of candidates) {
    if (fileSet.has(cand)) return cand;
  }
  return null;
}

function extractBindingNames(nameNode, out) {
  if (ts.isIdentifier(nameNode)) {
    out.push(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) {
        extractBindingNames(el.name, out);
      }
    }
  }
}

function hasExportModifier(node) {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function hasDefaultModifier(node) {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
}

function parseModuleGraph(repoRoot, files, pkgEntryMap) {
  const fileSet = new Set(files);
  const declaredExports = new Map(); // relPath -> Set<exportName>
  const reExportAll = new Map(); // relPath -> Set<targetRelPath>
  const namedReExports = new Map(); // relPath -> Array<{ target, imported, exported }>
  const consumed = new Map(); // targetRelPath -> Set<importedName | '*'>
  const usedProdPackagesByPkgDir = new Map(); // pkgDir -> Set<npmPackageName>

  const markConsumed = (target, symbol) => {
    if (!target) return;
    let set = consumed.get(target);
    if (!set) {
      set = new Set();
      consumed.set(target, set);
    }
    set.add(symbol);
  };

  const markProdPackageUsed = (pkgDir, specifier) => {
    if (!pkgDir) return;
    const pkgName = extractBarePackageName(specifier);
    if (!pkgName) return;
    let set = usedProdPackagesByPkgDir.get(pkgDir);
    if (!set) {
      set = new Set();
      usedProdPackagesByPkgDir.set(pkgDir, set);
    }
    set.add(pkgName);
  };

  for (const relPath of files) {
    const abs = path.join(repoRoot, relPath);
    const content = fs.readFileSync(abs, 'utf8');
    const scriptKind = relPath.endsWith('.tsx')
      ? ts.ScriptKind.TSX
      : /\.(?:mjs|js)$/.test(relPath)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, false, scriptKind);
    const prodPkgDir = getProdPackageDir(relPath);

    const ownExports = new Set();
    const starTargets = new Set();
    const reExports = [];

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        markProdPackageUsed(prodPkgDir, stmt.moduleSpecifier.text);
        const target = resolveImportTarget(relPath, stmt.moduleSpecifier.text, fileSet, pkgEntryMap);
        if (!target) continue;
        const clause = stmt.importClause;
        if (!clause) {
          markConsumed(target, '*');
          continue;
        }
        if (clause.name) {
          markConsumed(target, 'default');
        }
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            markConsumed(target, '*');
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              const imported = (el.propertyName ?? el.name).text;
              markConsumed(target, imported);
            }
          }
        }
        continue;
      }

      if (
        ts.isImportEqualsDeclaration(stmt) &&
        ts.isExternalModuleReference(stmt.moduleReference) &&
        ts.isStringLiteralLike(stmt.moduleReference.expression)
      ) {
        const spec = stmt.moduleReference.expression.text;
        markProdPackageUsed(prodPkgDir, spec);
        const target = resolveImportTarget(relPath, spec, fileSet, pkgEntryMap);
        markConsumed(target, '*');
        continue;
      }

      if (ts.isExportDeclaration(stmt)) {
        const spec =
          stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
            ? stmt.moduleSpecifier.text
            : null;
        if (spec) {
          markProdPackageUsed(prodPkgDir, spec);
        }
        const target = spec ? resolveImportTarget(relPath, spec, fileSet, pkgEntryMap) : null;

        if (!stmt.exportClause) {
          if (target) starTargets.add(target);
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          ownExports.add(stmt.exportClause.name.text);
          if (target) markConsumed(target, '*');
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            const exported = el.name.text;
            const imported = (el.propertyName ?? el.name).text;
            ownExports.add(exported);
            if (target) {
              reExports.push({ target, imported, exported });
              markConsumed(target, imported);
            }
          }
        }
        continue;
      }

      if (ts.isExportAssignment(stmt)) {
        ownExports.add('default');
        continue;
      }

      if (hasExportModifier(stmt)) {
        if (hasDefaultModifier(stmt)) {
          ownExports.add('default');
        } else if (
          (ts.isFunctionDeclaration(stmt) ||
            ts.isClassDeclaration(stmt) ||
            ts.isInterfaceDeclaration(stmt) ||
            ts.isTypeAliasDeclaration(stmt) ||
            ts.isEnumDeclaration(stmt)) &&
          stmt.name
        ) {
          ownExports.add(stmt.name.text);
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            const names = [];
            extractBindingNames(decl.name, names);
            for (const n of names) ownExports.add(n);
          }
        }
      }
    }

    // Walk dynamic import('...'), require('...'), require.resolve('...'), import.meta.resolve('...'), and import('...').Type references
    function visitDynamic(node) {
      if (
        ts.isCallExpression(node) &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        const spec = node.arguments[0].text;
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          markProdPackageUsed(prodPkgDir, spec);
          const target = resolveImportTarget(relPath, spec, fileSet, pkgEntryMap);
          markConsumed(target, '*');
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          markProdPackageUsed(prodPkgDir, spec);
        } else if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'resolve' &&
          ((ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === 'require') ||
            (ts.isMetaProperty(node.expression.expression) &&
              node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword))
        ) {
          markProdPackageUsed(prodPkgDir, spec);
        }
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteralLike(node.argument.literal)
      ) {
        markProdPackageUsed(prodPkgDir, node.argument.literal.text);
        const target = resolveImportTarget(
          relPath,
          node.argument.literal.text,
          fileSet,
          pkgEntryMap,
        );
        markConsumed(target, '*');
      }
      ts.forEachChild(node, visitDynamic);
    }
    ts.forEachChild(sf, visitDynamic);

    declaredExports.set(relPath, ownExports);
    reExportAll.set(relPath, starTargets);
    namedReExports.set(relPath, reExports);
  }

  // Propagate wildcard consumption (`*`) and public entrypoint reachability transitively through `export *`
  const wildcardModules = new Set();
  for (const relPath of files) {
    if (isPublicEntrypoint(relPath)) {
      wildcardModules.add(relPath);
    }
  }
  for (const [target, syms] of consumed.entries()) {
    if (syms.has('*')) wildcardModules.add(target);
  }

  const queue = [...wildcardModules];
  while (queue.length > 0) {
    const cur = queue.shift();
    markConsumed(cur, '*');
    for (const starTarget of reExportAll.get(cur) ?? []) {
      if (!wildcardModules.has(starTarget)) {
        wildcardModules.add(starTarget);
        queue.push(starTarget);
      }
    }
  }

  // Propagate named imports that hit a barrel using `export * from './child.js'`
  let changed = true;
  while (changed) {
    changed = false;
    for (const [mod, syms] of [...consumed.entries()]) {
      if (syms.has('*')) continue;
      for (const sym of syms) {
        for (const starTarget of reExportAll.get(mod) ?? []) {
          const childSet = consumed.get(starTarget);
          if (!childSet || (!childSet.has('*') && !childSet.has(sym))) {
            markConsumed(starTarget, sym);
            changed = true;
          }
        }
      }
    }
  }

  return { declaredExports, consumed, usedProdPackagesByPkgDir };
}

function getAutomaticJsxRuntimePackages(repoRoot, pkgDir, files) {
  const runtimes = new Set();
  const hasProdTsx = files.some(
    (relPath) => getProdPackageDir(relPath) === pkgDir && relPath.endsWith('.tsx'),
  );
  if (!hasProdTsx) return runtimes;
  const absPkgDir = path.join(repoRoot, 'packages', pkgDir);
  if (!fs.existsSync(absPkgDir)) return runtimes;
  for (const ent of fs.readdirSync(absPkgDir, { withFileTypes: true })) {
    if (
      !ent.isFile() ||
      !/^tsconfig.*\.json$/i.test(ent.name) ||
      /^tsconfig\.(?:.*\.)?(?:test|spec|e2e)(?:\..*)?\.json$/i.test(ent.name)
    ) {
      continue;
    }
    const filePath = path.join(absPkgDir, ent.name);
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = ts.parseConfigFileTextToJson(filePath, raw);
    if (!parsed.config || parsed.error) continue;
    const resolved = ts.parseJsonConfigFileContent(
      parsed.config,
      ts.sys,
      absPkgDir,
      undefined,
      filePath,
    );
    const jsx = resolved.options?.jsx;
    if (jsx === ts.JsxEmit.ReactJSX || jsx === ts.JsxEmit.ReactJSXDev) {
      const importSource =
        typeof resolved.options.jsxImportSource === 'string' &&
        resolved.options.jsxImportSource.trim()
          ? resolved.options.jsxImportSource.trim()
          : 'react';
      runtimes.add(extractBarePackageName(importSource) ?? importSource);
    }
  }
  return runtimes;
}

export function checkUnusedExports(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const baselinePath = options.baselinePath ?? DEFAULT_BASELINE_PATH;

  let baselineEntries = [];
  if (baselinePath && fs.existsSync(baselinePath)) {
    const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    if (Array.isArray(parsed.unusedExports)) {
      baselineEntries = parsed.unusedExports;
    }
  }
  const baselineSet = new Set(baselineEntries);
  const usedBaseline = new Set();

  const files = collectSourceFiles(repoRoot);
  const pkgEntryMap = buildWorkspacePackageEntryMap(repoRoot);
  const { declaredExports, consumed, usedProdPackagesByPkgDir } = parseModuleGraph(
    repoRoot,
    files,
    pkgEntryMap,
  );

  const violations = [];
  const detectedUnused = [];

  for (const relPath of files) {
    if (!relPath.startsWith('packages/')) continue;
    if (!/\.(?:ts|tsx)$/.test(relPath)) continue;
    if (isPublicEntrypoint(relPath) || isTestOrFixtureFile(relPath)) continue;

    const exportsOfFile = declaredExports.get(relPath);
    if (!exportsOfFile || exportsOfFile.size === 0) continue;
    const consumedOfFile = consumed.get(relPath);
    if (consumedOfFile?.has('*')) continue;

    for (const sym of [...exportsOfFile].sort()) {
      if (!consumedOfFile?.has(sym)) {
        const key = `${relPath}#${sym}`;
        detectedUnused.push(key);
        if (baselineSet.has(key)) {
          usedBaseline.add(key);
        } else {
          violations.push({
            rule: 'unused-export',
            path: relPath,
            symbol: sym,
            message: `Exported symbol "${sym}" in "${relPath}" is never imported outside this module`,
            fix: `Remove the "export" keyword from "${sym}" in "${relPath}" (keep it module-private), or delete it if unused locally.`,
          });
        }
      }
    }
  }

  // Check declared production dependencies in packages/*/package.json against real production imports
  const packagesDir = path.join(repoRoot, 'packages');
  let checkedProdDeps = 0;
  if (fs.existsSync(packagesDir)) {
    for (const ent of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const pkgDir = ent.name;
      const manifestRel = `packages/${pkgDir}/package.json`;
      const manifestAbs = path.join(repoRoot, manifestRel);
      if (!fs.existsSync(manifestAbs)) continue;
      const pkgJson = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
      const prodDeps = Object.keys(pkgJson.dependencies ?? {}).sort();
      if (prodDeps.length === 0) continue;

      const usedDeps = new Set(usedProdPackagesByPkgDir.get(pkgDir) ?? []);
      for (const jsxPkg of getAutomaticJsxRuntimePackages(repoRoot, pkgDir, files)) {
        usedDeps.add(jsxPkg);
      }

      for (const depName of prodDeps) {
        checkedProdDeps += 1;
        if (!usedDeps.has(depName)) {
          violations.push({
            rule: 'unused-prod-dependency',
            path: manifestRel,
            symbol: depName,
            message: `Production dependency "${depName}" declared in "${manifestRel}" is never imported by production source files`,
            fix: `Remove unused production dependency "${depName}" from "${manifestRel}" (or move it to "devDependencies" if only used by tests or scripts), then run "pnpm install".`,
          });
        }
      }
    }
  }

  for (const entry of baselineEntries) {
    if (!usedBaseline.has(entry)) {
      violations.push({
        rule: 'stale-unused-export-exemption',
        path: 'tooling/checks/unused-exports-baseline.json',
        symbol: entry,
        message: `Stale unusedExports baseline entry "${entry}" is now either used or removed`,
        fix: `Remove "${entry}" from "unusedExports" in tooling/checks/unused-exports-baseline.json to lock the ratchet.`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    checkedFiles: files.length,
    checkedProdDeps,
    baselinedCount: baselineEntries.length,
    detectedUnused,
    violations,
  };
}

export function formatUnusedExportsReport(result) {
  if (result.ok) {
    return `[check-unused-exports] OK: Scanned ${result.checkedFiles} modules and ${result.checkedProdDeps ?? 0} production dep(s) (${result.baselinedCount} ratcheted legacy unused exports).\n`;
  }
  const lines = [
    `[check-unused-exports] FAILED with ${result.violations.length} violation(s):`,
    '',
  ];
  for (const [idx, v] of result.violations.entries()) {
    lines.push(`  ${idx + 1}. [${v.rule}] ${v.path}${v.symbol ? ` (${v.symbol})` : ''}`);
    lines.push(`     Problem: ${v.message}`);
    lines.push(`     How to fix: ${v.fix}`);
  }
  lines.push('');
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkUnusedExports();
  const report = formatUnusedExportsReport(result);
  if (result.ok) {
    process.stdout.write(report);
    process.exit(0);
  } else {
    process.stderr.write(report);
    process.exit(1);
  }
}
