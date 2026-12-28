#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
const DEFAULT_BASELINE_PATH = path.join(SCRIPT_DIR, 'unused-exports-baseline.json');

const EXCLUDED_DIRS = new Set(['dist', 'dist-test', 'node_modules', 'target', 'staging', '.git']);

function isPublicEntrypoint(relPath) {
  if (/^packages\/[^/]+\/src\/index\.tsx?$/.test(relPath)) return true;
  if (relPath === 'packages/daemon/src/cli/main.ts') return true;
  if (relPath === 'packages/web/src/client/main.tsx') return true;
  return false;
}

function getFeatureName(relPath) {
  const m = /^packages\/web\/src\/client\/features\/([^/]+)\//.exec(relPath);
  return m ? m[1] : null;
}

function isFeatureBarrelFile(relPath) {
  return /^packages\/web\/src\/client\/features\/[^/]+\/index\.tsx?$/.test(relPath);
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
          if (/\.d\.[cm]?ts$/i.test(ent.name)) continue;
          const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
          if (
            /\.(?:ts|tsx|mts|cts|mjs|cjs|jsx)$/.test(ent.name) ||
            /^packages\/[^/]+\/bin\/.+\.(?:js|cjs|mjs)$/.test(rel)
          ) {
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
    for (const candidate of [
      `packages/${ent.name}/src/index.ts`,
      `packages/${ent.name}/src/index.tsx`,
    ]) {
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
  const stripped = rawBase.replace(/\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i, '');

  const candidates = [
    rawBase,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    `${stripped}.mjs`,
    `${stripped}.cjs`,
    `${stripped}.jsx`,
    `${rawBase}/index.ts`,
    `${rawBase}/index.tsx`,
    `${rawBase}/index.mts`,
    `${rawBase}/index.cts`,
    `${stripped}/index.ts`,
    `${stripped}/index.tsx`,
    `${stripped}/index.mts`,
    `${stripped}/index.cts`,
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

function unwrapExpr(expr) {
  let cur = expr;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isNodeModuleSpecifier(spec) {
  return spec === 'node:module' || spec === 'module';
}

function lookupScopeBinding(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].has(name)) {
      return scopes[i].get(name);
    }
  }
  return null;
}

function isUnshadowedOrAliasRequireIdent(expr, scopes) {
  if (!expr || !ts.isIdentifier(expr)) return false;
  const binding = lookupScopeBinding(scopes, expr.text);
  if (binding === 'requireAlias') return true;
  return expr.text === 'require' && binding === null;
}

function isDirectRequireNodeModuleCall(expr, scopes) {
  const unwrapped = unwrapExpr(expr);
  if (!unwrapped || !ts.isCallExpression(unwrapped) || unwrapped.arguments.length < 1) {
    return false;
  }
  if (!ts.isStringLiteralLike(unwrapped.arguments[0])) return false;
  if (!isNodeModuleSpecifier(unwrapped.arguments[0].text)) return false;
  return isUnshadowedOrAliasRequireIdent(unwrapExpr(unwrapped.expression), scopes);
}

function isModuleNamespaceExpr(expr, scopes) {
  const unwrapped = unwrapExpr(expr);
  if (!unwrapped) return false;
  if (ts.isIdentifier(unwrapped) && lookupScopeBinding(scopes, unwrapped.text) === 'moduleNs') {
    return true;
  }
  return isDirectRequireNodeModuleCall(unwrapped, scopes);
}

function isCreateRequireRef(expr, scopes) {
  const unwrapped = unwrapExpr(expr);
  if (!unwrapped) return false;
  if (ts.isIdentifier(unwrapped)) {
    return lookupScopeBinding(scopes, unwrapped.text) === 'createRequire';
  }
  if (ts.isPropertyAccessExpression(unwrapped) && unwrapped.name.text === 'createRequire') {
    return isModuleNamespaceExpr(unwrapped.expression, scopes);
  }
  return false;
}

function isCreateRequireCall(expr, scopes) {
  const unwrapped = unwrapExpr(expr);
  if (!unwrapped || !ts.isCallExpression(unwrapped)) return false;
  return isCreateRequireRef(unwrapped.expression, scopes);
}

function bindVariableDeclaration(decl, targetScope, scopes) {
  const init = decl.initializer ? unwrapExpr(decl.initializer) : null;
  if (ts.isIdentifier(decl.name)) {
    if (init && isCreateRequireCall(init, scopes)) {
      targetScope.set(decl.name.text, 'requireAlias');
      return;
    }
    if (init && isCreateRequireRef(init, scopes)) {
      targetScope.set(decl.name.text, 'createRequire');
      return;
    }
    if (init && isModuleNamespaceExpr(init, scopes)) {
      targetScope.set(decl.name.text, 'moduleNs');
      return;
    }
    targetScope.set(decl.name.text, 'other');
    return;
  }
  if (ts.isObjectBindingPattern(decl.name) && init && isModuleNamespaceExpr(init, scopes)) {
    for (const el of decl.name.elements) {
      if (!ts.isBindingElement(el)) continue;
      const propName = el.propertyName
        ? ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)
          ? el.propertyName.text
          : null
        : ts.isIdentifier(el.name)
          ? el.name.text
          : null;
      if (propName === 'createRequire' && ts.isIdentifier(el.name)) {
        targetScope.set(el.name.text, 'createRequire');
      } else {
        const names = [];
        extractBindingNames(el.name, names);
        for (const n of names) targetScope.set(n, 'other');
      }
    }
    return;
  }
  const names = [];
  extractBindingNames(decl.name, names);
  for (const n of names) targetScope.set(n, 'other');
}

function isFunctionLikeScopeNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function registerHoistedVarDeclarations(rootNode, targetScope, scopes) {
  function walk(node) {
    if (node !== rootNode && isFunctionLikeScopeNode(node)) {
      return;
    }
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) {
      for (const decl of node.declarations) {
        bindVariableDeclaration(decl, targetScope, scopes);
      }
    }
    ts.forEachChild(node, walk);
  }
  ts.forEachChild(rootNode, walk);
}

function registerDirectStatementBindings(statements, targetScope, scopes, varScope = targetScope) {
  // First hoist function/class declarations and value-level module imports
  for (const stmt of statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const isNodeMod = isNodeModuleSpecifier(stmt.moduleSpecifier.text);
      const clause = stmt.importClause;
      if (!clause || clause.isTypeOnly) continue;
      if (clause.name) {
        targetScope.set(clause.name.text, isNodeMod ? 'moduleNs' : 'other');
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          targetScope.set(clause.namedBindings.name.text, isNodeMod ? 'moduleNs' : 'other');
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const imported = (el.propertyName ?? el.name).text;
            targetScope.set(
              el.name.text,
              isNodeMod && imported === 'createRequire' ? 'createRequire' : 'other',
            );
          }
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      ts.isExternalModuleReference(stmt.moduleReference) &&
      ts.isStringLiteralLike(stmt.moduleReference.expression)
    ) {
      const isNodeMod = isNodeModuleSpecifier(stmt.moduleReference.expression.text);
      targetScope.set(stmt.name.text, isNodeMod ? 'moduleNs' : 'other');
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
      targetScope.set(stmt.name.text, 'other');
    }
  }
  // Then register variable declarations in source order so `const { createRequire } = require('node:module'); const req = createRequire(...)` resolves cleanly
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      const isBlockScoped = (stmt.declarationList.flags & ts.NodeFlags.BlockScoped) !== 0;
      const destScope = isBlockScoped ? targetScope : varScope;
      for (const decl of stmt.declarationList.declarations) {
        bindVariableDeclaration(decl, destScope, scopes);
      }
    }
  }
}

function parseModuleGraph(repoRoot, files, pkgEntryMap) {
  const fileSet = new Set(files);
  const declaredExports = new Map(); // relPath -> Set<exportName>
  const reExportAll = new Map(); // relPath -> Set<targetRelPath>
  const namedReExports = new Map(); // relPath -> Array<{ target, imported, exported }>
  const isPureBarrel = new Map(); // relPath -> boolean (only export declarations)
  const consumed = new Map(); // targetRelPath -> Set<importedName | '*'> (all consumers)
  const prodConsumed = new Map(); // targetRelPath -> Set<importedName | '*'> (non-test consumers)
  const crossFeatureProdConsumed = new Map(); // targetRelPath -> Set<importedName | '*'>
  const usedProdPackagesByPkgDir = new Map(); // pkgDir -> Set<npmPackageName>

  const markMap = (map, target, symbol) => {
    if (!target) return;
    let set = map.get(target);
    if (!set) {
      set = new Set();
      map.set(target, set);
    }
    set.add(symbol);
  };

  const makeMarkConsumed = (fromRelPath) => {
    const fromIsTest = isTestOrFixtureFile(fromRelPath);
    const fromFeature = getFeatureName(fromRelPath);
    return (target, symbol) => {
      if (!target) return;
      markMap(consumed, target, symbol);
      if (!fromIsTest) {
        markMap(prodConsumed, target, symbol);
        const targetFeature = getFeatureName(target);
        if (targetFeature && fromFeature !== targetFeature) {
          markMap(crossFeatureProdConsumed, target, symbol);
        }
      }
    };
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
    const markConsumed = makeMarkConsumed(relPath);
    const abs = path.join(repoRoot, relPath);
    const content = fs.readFileSync(abs, 'utf8');
    const scriptKind = relPath.endsWith('.tsx')
      ? ts.ScriptKind.TSX
      : relPath.endsWith('.jsx')
        ? ts.ScriptKind.JSX
        : /\.(?:mjs|cjs|js)$/.test(relPath)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, false, scriptKind);
    const prodPkgDir = getProdPackageDir(relPath);

    const ownExports = new Set();
    const starTargets = new Set();
    const reExports = [];
    let hasReExportDecl = false;
    let hasNonReExportStmt = false;

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        markProdPackageUsed(prodPkgDir, stmt.moduleSpecifier.text);
        const target = resolveImportTarget(
          relPath,
          stmt.moduleSpecifier.text,
          fileSet,
          pkgEntryMap,
        );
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
          hasReExportDecl = true;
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

      hasNonReExportStmt = true;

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

    // Walk dynamic import('...'), unshadowed/createRequire-aliased require(...) / require.resolve(...),
    // import.meta.resolve('...'), and import('...').Type references with lexical scope tracking.
    const rootScope = new Map();
    const scopes = [rootScope];
    const varScopes = [rootScope];
    registerHoistedVarDeclarations(sf, rootScope, scopes);
    registerDirectStatementBindings(sf.statements, rootScope, scopes, rootScope);

    function visitDynamic(node) {
      if (
        ts.isCallExpression(node) &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        const spec = node.arguments[0].text;
        const callee = unwrapExpr(node.expression);
        if (callee.kind === ts.SyntaxKind.ImportKeyword) {
          markProdPackageUsed(prodPkgDir, spec);
          const target = resolveImportTarget(relPath, spec, fileSet, pkgEntryMap);
          markConsumed(target, '*');
        } else if (
          isUnshadowedOrAliasRequireIdent(callee, scopes) ||
          isCreateRequireCall(callee, scopes)
        ) {
          markProdPackageUsed(prodPkgDir, spec);
        } else if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === 'resolve' &&
          (isUnshadowedOrAliasRequireIdent(unwrapExpr(callee.expression), scopes) ||
            isCreateRequireCall(unwrapExpr(callee.expression), scopes) ||
            (ts.isMetaProperty(unwrapExpr(callee.expression)) &&
              unwrapExpr(callee.expression).keywordToken === ts.SyntaxKind.ImportKeyword))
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

      if (isFunctionLikeScopeNode(node)) {
        const fnScope = new Map();
        if (ts.isFunctionExpression(node) && node.name) {
          fnScope.set(node.name.text, 'other');
        }
        for (const param of node.parameters) {
          const names = [];
          extractBindingNames(param.name, names);
          for (const n of names) fnScope.set(n, 'other');
        }
        scopes.push(fnScope);
        varScopes.push(fnScope);
        registerHoistedVarDeclarations(node, fnScope, scopes);
        ts.forEachChild(node, visitDynamic);
        varScopes.pop();
        scopes.pop();
        return;
      }

      if (ts.isBlock(node) || ts.isModuleBlock(node)) {
        const blockScope = new Map();
        scopes.push(blockScope);
        registerDirectStatementBindings(
          node.statements,
          blockScope,
          scopes,
          varScopes[varScopes.length - 1],
        );
        ts.forEachChild(node, visitDynamic);
        scopes.pop();
        return;
      }

      if (ts.isCaseBlock(node)) {
        const caseBlockScope = new Map();
        scopes.push(caseBlockScope);
        const curVarScope = varScopes[varScopes.length - 1];
        for (const clause of node.clauses) {
          registerDirectStatementBindings(clause.statements, caseBlockScope, scopes, curVarScope);
        }
        ts.forEachChild(node, visitDynamic);
        scopes.pop();
        return;
      }

      if (ts.isCatchClause(node)) {
        const catchScope = new Map();
        if (node.variableDeclaration) {
          const names = [];
          extractBindingNames(node.variableDeclaration.name, names);
          for (const n of names) catchScope.set(n, 'other');
        }
        scopes.push(catchScope);
        ts.forEachChild(node, visitDynamic);
        scopes.pop();
        return;
      }

      if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
        const forScope = new Map();
        scopes.push(forScope);
        if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
          for (const decl of node.initializer.declarations) {
            bindVariableDeclaration(decl, forScope, scopes);
          }
        }
        ts.forEachChild(node, visitDynamic);
        scopes.pop();
        return;
      }

      if (ts.isClassExpression(node) && node.name) {
        const clsScope = new Map([[node.name.text, 'other']]);
        scopes.push(clsScope);
        ts.forEachChild(node, visitDynamic);
        scopes.pop();
        return;
      }

      ts.forEachChild(node, visitDynamic);
    }
    ts.forEachChild(sf, visitDynamic);

    declaredExports.set(relPath, ownExports);
    reExportAll.set(relPath, starTargets);
    namedReExports.set(relPath, reExports);
    isPureBarrel.set(relPath, hasReExportDecl && !hasNonReExportStmt);
  }

  // Note: Track production-only consumption separately so a test importing a re-export barrel
  // or dead TSX component never masks 0-production-consumer code.
  const propagateStar = (targetMap, includeEntrypoints) => {
    const wild = new Set();
    if (includeEntrypoints) {
      for (const relPath of files) {
        if (isPublicEntrypoint(relPath)) {
          wild.add(relPath);
        }
      }
    }
    for (const [target, syms] of targetMap.entries()) {
      if (syms.has('*')) wild.add(target);
    }
    const queue = [...wild];
    while (queue.length > 0) {
      const cur = queue.shift();
      markMap(targetMap, cur, '*');
      for (const starTarget of reExportAll.get(cur) ?? []) {
        if (!wild.has(starTarget)) {
          wild.add(starTarget);
          queue.push(starTarget);
        }
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const [mod, syms] of [...targetMap.entries()]) {
        if (syms.has('*')) continue;
        for (const sym of syms) {
          for (const starTarget of reExportAll.get(mod) ?? []) {
            const childSet = targetMap.get(starTarget);
            if (!childSet || (!childSet.has('*') && !childSet.has(sym))) {
              markMap(targetMap, starTarget, sym);
              changed = true;
            }
          }
        }
      }
    }
  };

  propagateStar(consumed, true);
  propagateStar(prodConsumed, true);
  propagateStar(crossFeatureProdConsumed, false);

  // Re-evaluate barrel pass-through for prodConsumed: symbols re-exported by a barrel only count
  // as prod-consumed on the barrel's target if the barrel itself is prod-consumed for that symbol!
  // (We already marked target when parsing namedReExports above for direct callers; compute
  // direct-only prod consumption graph excluding pure dead barrels to detect dead export* barrels
  // and unused TSX components accurately.)
  const directProdConsumed = new Map();
  const directCrossFeatureProdConsumed = new Map();
  const nonBarrelProdReExportSources = new Map(); // barrelRel -> Array<{ target, imported, exported }>
  for (const relPath of files) {
    if (isTestOrFixtureFile(relPath)) continue;
    const fromFeature = getFeatureName(relPath);
    const abs = path.join(repoRoot, relPath);
    const content = fs.readFileSync(abs, 'utf8');
    const scriptKind = relPath.endsWith('.tsx')
      ? ts.ScriptKind.TSX
      : relPath.endsWith('.jsx')
        ? ts.ScriptKind.JSX
        : /\.(?:mjs|cjs|js)$/.test(relPath)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, false, scriptKind);
    const markDirect = (target, sym) => {
      if (!target) return;
      markMap(directProdConsumed, target, sym);
      const targetFeature = getFeatureName(target);
      if (targetFeature && fromFeature !== targetFeature) {
        markMap(directCrossFeatureProdConsumed, target, sym);
      }
    };
    const isBarrel = isPureBarrel.get(relPath) === true;
    const reExpList = [];
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = resolveImportTarget(
          relPath,
          stmt.moduleSpecifier.text,
          fileSet,
          pkgEntryMap,
        );
        if (!target) continue;
        const clause = stmt.importClause;
        if (!clause) markDirect(target, '*');
        else {
          if (clause.name) markDirect(target, 'default');
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) markDirect(target, '*');
            else if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                markDirect(target, (el.propertyName ?? el.name).text);
              }
            }
          }
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const target = resolveImportTarget(
          relPath,
          stmt.moduleSpecifier.text,
          fileSet,
          pkgEntryMap,
        );
        if (!target) continue;
        if (isBarrel && !isPublicEntrypoint(relPath)) {
          if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
            for (const el of stmt.exportClause.elements) {
              reExpList.push({
                target,
                imported: (el.propertyName ?? el.name).text,
                exported: el.name.text,
              });
            }
          }
        } else {
          if (!stmt.exportClause || ts.isNamespaceExport(stmt.exportClause))
            markDirect(target, '*');
          else if (ts.isNamedExports(stmt.exportClause)) {
            for (const el of stmt.exportClause.elements) {
              markDirect(target, (el.propertyName ?? el.name).text);
            }
          }
        }
      }
    }
    const visitDyn = (node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        const target = resolveImportTarget(relPath, node.arguments[0].text, fileSet, pkgEntryMap);
        markDirect(target, '*');
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteralLike(node.argument.literal)
      ) {
        const target = resolveImportTarget(
          relPath,
          node.argument.literal.text,
          fileSet,
          pkgEntryMap,
        );
        markDirect(target, '*');
      }
      ts.forEachChild(node, visitDyn);
    };
    ts.forEachChild(sf, visitDyn);
    if (reExpList.length > 0) nonBarrelProdReExportSources.set(relPath, reExpList);
  }
  // Propagate through non-entrypoint pure barrels ONLY for symbols actually imported from the barrel
  const propagateBarrelEdges = (targetMap, includeEntrypoints) => {
    if (includeEntrypoints) {
      for (const relPath of files) {
        if (isPublicEntrypoint(relPath)) markMap(targetMap, relPath, '*');
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const [mod, syms] of [...targetMap.entries()]) {
        if (syms.has('*')) {
          for (const starTarget of reExportAll.get(mod) ?? []) {
            if (!targetMap.get(starTarget)?.has('*')) {
              markMap(targetMap, starTarget, '*');
              changed = true;
            }
          }
          for (const reExp of nonBarrelProdReExportSources.get(mod) ?? []) {
            const cs = targetMap.get(reExp.target);
            if (!cs || (!cs.has('*') && !cs.has(reExp.imported))) {
              markMap(targetMap, reExp.target, reExp.imported);
              changed = true;
            }
          }
        } else {
          for (const sym of syms) {
            for (const starTarget of reExportAll.get(mod) ?? []) {
              const cs = targetMap.get(starTarget);
              if (!cs || (!cs.has('*') && !cs.has(sym))) {
                markMap(targetMap, starTarget, sym);
                changed = true;
              }
            }
            for (const reExp of nonBarrelProdReExportSources.get(mod) ?? []) {
              if (reExp.exported !== sym) continue;
              const cs = targetMap.get(reExp.target);
              if (!cs || (!cs.has('*') && !cs.has(reExp.imported))) {
                markMap(targetMap, reExp.target, reExp.imported);
                changed = true;
              }
            }
          }
        }
      }
    }
  };
  propagateBarrelEdges(directProdConsumed, true);
  propagateBarrelEdges(directCrossFeatureProdConsumed, false);

  return {
    declaredExports,
    reExportAll,
    isPureBarrel,
    consumed,
    prodConsumed: directProdConsumed,
    crossFeatureProdConsumed: directCrossFeatureProdConsumed,
    usedProdPackagesByPkgDir,
  };
}

function normalizePathKey(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function getAutomaticJsxRuntimePackages(repoRoot, pkgDir, files) {
  const runtimes = new Set();
  const prodJsxFileKeys = new Set(
    files
      .filter((relPath) => getProdPackageDir(relPath) === pkgDir && /\.(?:tsx|jsx)$/i.test(relPath))
      .map(normalizePathKey),
  );
  if (prodJsxFileKeys.size === 0) return runtimes;
  const absPkgDir = path.join(repoRoot, 'packages', pkgDir);
  if (!fs.existsSync(absPkgDir)) return runtimes;
  for (const ent of fs.readdirSync(absPkgDir, { withFileTypes: true })) {
    if (
      !ent.isFile() ||
      !/^tsconfig.*\.json$/i.test(ent.name) ||
      /^tsconfig\.(?:.*\.)?(?:tests?|specs?|e2e)(?:\..*)?\.json$/i.test(ent.name)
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
      const coversProdJsx = (resolved.fileNames ?? []).some((absFileName) => {
        const rel = path.relative(repoRoot, path.resolve(absFileName)).replace(/\\/g, '/');
        return prodJsxFileKeys.has(normalizePathKey(rel));
      });
      if (!coversProdJsx) continue;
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
  const {
    declaredExports,
    reExportAll,
    isPureBarrel,
    consumed,
    prodConsumed,
    crossFeatureProdConsumed,
    usedProdPackagesByPkgDir,
  } = parseModuleGraph(repoRoot, files, pkgEntryMap);

  const violations = [];
  const detectedUnused = [];
  let testOnlyExportsCount = 0;
  const reportedKeys = new Set();

  const recordViolation = (rule, relPath, symbol, message, fix) => {
    const key = `${relPath}#${symbol}`;
    if (reportedKeys.has(key)) return;
    reportedKeys.add(key);
    detectedUnused.push(key);
    if (baselineSet.has(key)) {
      usedBaseline.add(key);
    } else {
      violations.push({ rule, path: relPath, symbol, message, fix });
    }
  };

  for (const relPath of files) {
    if (!relPath.startsWith('packages/')) continue;
    if (!/\.(?:ts|tsx)$/.test(relPath)) continue;
    if (isPublicEntrypoint(relPath) || isTestOrFixtureFile(relPath)) continue;

    const starTargets = reExportAll.get(relPath);
    const isBarrel = isPureBarrel.get(relPath) === true;
    const prodOfFile = prodConsumed.get(relPath);
    const consumedOfFile = consumed.get(relPath);

    // 1. Flag dead `export *` / pure re-export barrels with 0 production consumers (even if tests import them).
    if (isBarrel && (starTargets?.size ?? 0) > 0 && (!prodOfFile || prodOfFile.size === 0)) {
      recordViolation(
        'dead-reexport-barrel',
        relPath,
        '*',
        `Pure re-export barrel "${relPath}" has 0 production consumers`,
        `Delete "${relPath}" and update any test imports to target the concrete module directly (zero forwarding barrels).`,
      );
      continue;
    }

    // 2. For Web feature public index barrels, enforce that every re-exported symbol has at least one cross-feature production consumer.
    if (isFeatureBarrelFile(relPath)) {
      const exportsOfFile = declaredExports.get(relPath) ?? new Set();
      const crossProd = crossFeatureProdConsumed.get(relPath);
      if (!crossProd?.has('*')) {
        for (const sym of [...exportsOfFile].sort()) {
          if (!crossProd?.has(sym)) {
            recordViolation(
              'unused-feature-export',
              relPath,
              sym,
              `Feature barrel "${relPath}" exports "${sym}" with 0 cross-feature production consumers`,
              `Remove "${sym}" from "${relPath}" and the sibling interface.json (keep it private inside the feature slice).`,
            );
          }
        }
      }
      continue;
    }

    const exportsOfFile = declaredExports.get(relPath);
    if (!exportsOfFile || exportsOfFile.size === 0) continue;

    for (const sym of [...exportsOfFile].sort()) {
      const isProdUsed = Boolean(prodOfFile?.has('*') || prodOfFile?.has(sym));
      const isAnyUsed = Boolean(consumedOfFile?.has('*') || consumedOfFile?.has(sym));
      if (!isAnyUsed) {
        recordViolation(
          'unused-export',
          relPath,
          sym,
          `Exported symbol "${sym}" in "${relPath}" is never imported outside this module`,
          `Remove the "export" keyword from "${sym}" in "${relPath}" (keep it module-private), or delete it if unused locally.`,
        );
      } else if (!isProdUsed) {
        // Distinguish dead PascalCase React components in .tsx files from helper functions/types
        // imported directly by unit tests (and allow KitchenSinkPreview standalone design-system harness).
        const isPascalComponentExport =
          relPath.endsWith('.tsx') &&
          /^[A-Z][A-Za-z0-9]*$/.test(sym) &&
          !sym.endsWith('Props') &&
          relPath !== 'packages/web/src/client/shared/ui/KitchenSinkPreview.tsx';
        if (isPascalComponentExport) {
          recordViolation(
            'unused-tsx-component-export',
            relPath,
            sym,
            `TSX component export "${sym}" in "${relPath}" has 0 production consumers (referenced only by tests)`,
            `Delete dead component "${sym}" from "${relPath}" (and its test) or wire it into production rendering.`,
          );
        } else {
          testOnlyExportsCount += 1;
        }
      }
    }
  }

  // 3. Enforce every symbol listed in Web features/*/interface.json has a cross-feature production consumer.
  // Note: A feature exporting `./model.ts` symbols directly does NOT need to re-export them from `./index.ts` as well,
  // and `interface.json` itself must only declare symbols imported outside this feature by production code.
  const featuresDir = path.join(repoRoot, 'packages/web/src/client/features');
  if (fs.existsSync(featuresDir)) {
    for (const ent of fs.readdirSync(featuresDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const manifestAbs = path.join(featuresDir, ent.name, 'interface.json');
      if (!fs.existsSync(manifestAbs)) continue;
      const manifestRel = path.relative(repoRoot, manifestAbs).replace(/\\/g, '/');
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
      } catch {
        continue;
      }
      for (const [spec, entry] of Object.entries(parsed?.modules ?? {})) {
        const targetRel = path.posix
          .normalize(path.posix.join(path.posix.dirname(manifestRel), spec))
          .replace(/\\/g, '/');
        const crossProd = crossFeatureProdConsumed.get(targetRel);
        if (crossProd?.has('*')) continue;
        for (const sym of Array.isArray(entry?.exports) ? entry.exports : []) {
          if (!crossProd?.has(sym)) {
            recordViolation(
              'unused-feature-export',
              manifestRel,
              `${spec}#${sym}`,
              `interface.json "${manifestRel}" exposes "${sym}" from "${spec}" with 0 cross-feature production consumers`,
              `Remove "${sym}" from "${manifestRel}" (and re-export barrel if applicable) so only real cross-feature contracts stay public.`,
            );
          }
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
    testOnlyExportsCount,
    baselinedCount: baselineEntries.length,
    detectedUnused,
    violations,
  };
}

export function formatUnusedExportsReport(result) {
  if (result.ok) {
    return `[check-unused-exports] OK: Scanned ${result.checkedFiles} modules and ${result.checkedProdDeps ?? 0} production dep(s) (${result.testOnlyExportsCount ?? 0} test-only helper export(s), ${result.baselinedCount} ratcheted legacy unused exports).\n`;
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
