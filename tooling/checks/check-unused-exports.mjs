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
          if (/\.(?:ts|tsx|mts|mjs)$/.test(ent.name)) {
            results.push(path.relative(repoRoot, full).replace(/\\/g, '/'));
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

  const markConsumed = (target, symbol) => {
    if (!target) return;
    let set = consumed.get(target);
    if (!set) {
      set = new Set();
      consumed.set(target, set);
    }
    set.add(symbol);
  };

  for (const relPath of files) {
    const abs = path.join(repoRoot, relPath);
    const content = fs.readFileSync(abs, 'utf8');
    const scriptKind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, false, scriptKind);

    const ownExports = new Set();
    const starTargets = new Set();
    const reExports = [];

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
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

      if (ts.isExportDeclaration(stmt)) {
        const spec =
          stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
            ? stmt.moduleSpecifier.text
            : null;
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

    // Walk dynamic import('...') and import('...').Type references inside expressions/types
    function visitDynamic(node) {
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const target = resolveImportTarget(relPath, node.arguments[0].text, fileSet, pkgEntryMap);
        markConsumed(target, '*');
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      ) {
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

  return { declaredExports, consumed };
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
  const { declaredExports, consumed } = parseModuleGraph(repoRoot, files, pkgEntryMap);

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
    baselinedCount: baselineEntries.length,
    detectedUnused,
    violations,
  };
}

export function formatUnusedExportsReport(result) {
  if (result.ok) {
    return `[check-unused-exports] OK: Scanned ${result.checkedFiles} modules (${result.baselinedCount} ratcheted legacy unused exports).\n`;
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
