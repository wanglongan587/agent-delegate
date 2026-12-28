#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');

function collectModuleReferences(source) {
  const found = [];
  const literal = (node) => (node !== undefined && ts.isStringLiteralLike(node) ? node.text : null);
  const extractNames = (elements) => elements.map((el) => (el.propertyName ?? el.name).text);

  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      found.push({
        specifier: literal(node.moduleSpecifier),
        names:
          clause === undefined || (bindings !== undefined && ts.isNamespaceImport(bindings))
            ? null
            : [
                ...(clause.name ? ['default'] : []),
                ...(bindings && ts.isNamedImports(bindings) ? extractNames(bindings.elements) : []),
              ],
        position: node.getStart(source),
      });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      found.push({
        specifier: literal(node.moduleSpecifier),
        names:
          node.exportClause && ts.isNamedExports(node.exportClause)
            ? extractNames(node.exportClause.elements)
            : null,
        position: node.getStart(source),
      });
    } else if (ts.isImportTypeNode(node)) {
      let head = node.qualifier;
      while (head && ts.isQualifiedName(head)) head = head.left;
      found.push({
        specifier: ts.isLiteralTypeNode(node.argument) ? literal(node.argument.literal) : null,
        names: head && ts.isIdentifier(head) ? [head.text] : null,
        position: node.getStart(source),
      });
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const isDynamicImport = expr.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(expr) && expr.text === 'require';
      if (isDynamicImport || isRequire) {
        found.push({
          specifier: literal(node.arguments[0]),
          names: null,
          position: node.getStart(source),
        });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return found;
}

function collectWebSourceFiles(webSrcDir) {
  if (!fs.existsSync(webSrcDir)) return [];
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (['node_modules', 'dist', 'dist-test', '.git'].includes(entry.name)) continue;
        walk(full);
      } else if (
        entry.isFile() &&
        /\.[cm]?tsx?$/.test(entry.name) &&
        !entry.name.endsWith('.d.ts') &&
        !/\.(?:test|spec)\.[cm]?tsx?$/.test(entry.name)
      ) {
        files.push(full);
      }
    }
  }
  walk(webSrcDir);
  return files.sort();
}

function resolveLocalModule(specifier, fromFile) {
  if (!specifier.startsWith('.')) return null;
  const fromDir = path.dirname(fromFile);
  const raw = path.resolve(fromDir, specifier);
  const stripped = raw.replace(/\.(?:[cm]?js|jsx|ts|tsx)$/i, '');
  for (const candidate of [
    raw,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    path.join(raw, 'index.ts'),
    path.join(raw, 'index.tsx'),
    path.join(stripped, 'index.ts'),
    path.join(stripped, 'index.tsx'),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.normalize(candidate);
    }
  }
  return null;
}

function collectExportedSymbolNames(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const exported = new Set();

  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const sub = resolveLocalModule(stmt.moduleSpecifier.text, filePath);
        if (sub) {
          for (const sym of collectExportedSymbolNames(sub)) exported.add(sym);
        }
      } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          exported.add(el.name.text);
        }
      } else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) {
        exported.add(stmt.exportClause.name.text);
      }
      continue;
    }
    if (ts.isExportAssignment(stmt)) {
      exported.add('default');
      continue;
    }
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    if (!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
      exported.add('default');
    } else if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      exported.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) exported.add(decl.name.text);
      }
    }
  }
  return exported;
}

export function checkFeatureInterfaces(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const webClientDir = path.resolve(
    options.webClientDir ?? path.join(repoRoot, 'packages/web/src/client'),
  );
  const featuresRoot = path.join(webClientDir, 'features');
  const sharedRoot = path.join(webClientDir, 'shared');
  const appRoot = path.join(webClientDir, 'app');

  if (!fs.existsSync(featuresRoot)) {
    return {
      ok: true,
      featureCount: 0,
      violations: [],
    };
  }

  const featureNames = new Set(
    fs
      .readdirSync(featuresRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name),
  );

  const featureOwnerOf = (filePath) => {
    const rel = path.relative(featuresRoot, filePath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
    const head = rel.split(path.sep)[0];
    return featureNames.has(head) ? head : undefined;
  };

  const isInsideDir = (filePath, dirPath) => {
    if (!fs.existsSync(dirPath)) return false;
    const rel = path.relative(dirPath, filePath);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  };

  const violations = [];
  const publicInterfaces = new Map(); // normalizedTargetFile -> { feature, exports: Set<string>, purpose }

  for (const feature of [...featureNames].sort()) {
    const manifestPath = path.join(featuresRoot, feature, 'interface.json');
    const relManifest = path.relative(repoRoot, manifestPath).replace(/\\/g, '/');
    if (!fs.existsSync(manifestPath)) continue;

    let policy;
    try {
      policy = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      violations.push({
        rule: 'invalid-interface-manifest',
        path: relManifest,
        message: `Invalid JSON in ${relManifest}: ${err.message}`,
        fix: `Fix JSON syntax in ${relManifest} with { "owner": "@agent-delegate/web", "modules": { "./index.ts": { "exports": [...], "purpose": "..." } } }.`,
      });
      continue;
    }

    if (
      typeof policy?.owner !== 'string' ||
      policy.owner.trim().length === 0 ||
      !policy.modules ||
      typeof policy.modules !== 'object' ||
      Array.isArray(policy.modules)
    ) {
      violations.push({
        rule: 'invalid-interface-manifest',
        path: relManifest,
        message: `${relManifest} must declare a non-empty "owner" string and a "modules" map`,
        fix: `Update ${relManifest} to specify "owner" and explicit public "modules".`,
      });
      continue;
    }

    for (const [specifier, entry] of Object.entries(policy.modules)) {
      const target = resolveLocalModule(
        specifier,
        path.join(featuresRoot, feature, 'interface.json'),
      );
      const validNames =
        Array.isArray(entry?.exports) &&
        entry.exports.length > 0 &&
        entry.exports.every((n) => typeof n === 'string' && /^[$A-Z_a-z][$\w]*$/.test(n)) &&
        new Set(entry.exports).size === entry.exports.length;
      const validPurpose = typeof entry?.purpose === 'string' && entry.purpose.trim().length >= 20;

      if (
        !specifier.startsWith('./') ||
        specifier.split('/').includes('..') ||
        !target ||
        featureOwnerOf(target) !== feature ||
        !validNames ||
        !validPurpose
      ) {
        violations.push({
          rule: 'invalid-public-module',
          path: relManifest,
          message: `${relManifest}: invalid public module declaration "${specifier}"`,
          fix: `Ensure "${specifier}" resolves inside features/${feature}/, lists unique valid identifier names in "exports", and documents a >=20-char "purpose".`,
        });
        continue;
      }

      const actualExports = collectExportedSymbolNames(target);
      for (const sym of entry.exports) {
        if (!actualExports.has(sym)) {
          violations.push({
            rule: 'missing-declared-export',
            path: relManifest,
            message: `${relManifest}: module "${specifier}" declares "${sym}" in interface.json, but "${sym}" is not exported`,
            fix: `Either export "${sym}" from features/${feature}/${specifier.slice(2)} or remove "${sym}" from ${relManifest}.`,
          });
        }
      }

      publicInterfaces.set(target, {
        feature,
        exports: new Set(entry.exports),
        purpose: entry.purpose,
      });
    }
  }

  const allWebFiles = collectWebSourceFiles(path.resolve(webClientDir, '..'));
  for (const filePath of allWebFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);
    const relFrom = path.relative(repoRoot, filePath).replace(/\\/g, '/');
    const callerFeature = featureOwnerOf(filePath);
    const callerIsShared = isInsideDir(filePath, sharedRoot);

    for (const ref of collectModuleReferences(sf)) {
      const line = sf.getLineAndCharacterOfPosition(ref.position).line + 1;
      const loc = `${relFrom}:${line}`;
      if (ref.specifier === null) {
        violations.push({
          rule: 'dynamic-nonliteral-import',
          path: loc,
          message: `Non-literal module specifier at ${loc} cannot be statically verified`,
          fix: `Replace dynamic computed import at ${loc} with a static string literal import.`,
        });
        continue;
      }

      const target = resolveLocalModule(ref.specifier, filePath);
      if (!target) continue;

      const targetFeature = featureOwnerOf(target);
      const targetIsApp = isInsideDir(target, appRoot);

      if (callerIsShared && (targetFeature !== undefined || targetIsApp)) {
        violations.push({
          rule: 'shared-reverse-dependency',
          path: loc,
          message: `Shared module "${loc}" illegally imports from upper layer "${ref.specifier}"`,
          fix: `Move shared contracts/state down into client/shared/, or invert control via props/callbacks in client/app/. client/shared/ must never import features/* or app/*.`,
        });
        continue;
      }

      if (targetFeature === undefined || targetFeature === callerFeature) {
        continue;
      }

      const pub = publicInterfaces.get(target);
      if (!pub) {
        violations.push({
          rule: 'private-feature-module',
          path: loc,
          message: `Cross-feature import at ${loc} accesses private module "${ref.specifier}" of feature "${targetFeature}"`,
          fix: `Import only from the public module declared in packages/web/src/client/features/${targetFeature}/interface.json (typically "./index.js"), or move shared primitives to client/shared/.`,
        });
      } else if (ref.names === null) {
        violations.push({
          rule: 'wildcard-feature-import',
          path: loc,
          message: `Cross-feature import at ${loc} uses whole-module/namespace access on "${ref.specifier}"`,
          fix: `Use explicit named imports (import { Symbol } from '...') matching features/${targetFeature}/interface.json.`,
        });
      } else {
        for (const sym of ref.names) {
          if (!pub.exports.has(sym)) {
            violations.push({
              rule: 'private-feature-symbol',
              path: loc,
              message: `Cross-feature import at ${loc} imports undeclared symbol "${sym}" from feature "${targetFeature}"`,
              fix: `Keep "${sym}" private to features/${targetFeature}/, move shared logic to client/shared/, or explicitly register "${sym}" with a >=20-char purpose in features/${targetFeature}/interface.json.`,
            });
          }
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    featureCount: featureNames.size,
    violations,
  };
}

export function formatFeatureInterfacesReport(result) {
  if (result.ok) {
    return `[check-feature-interfaces] OK: Verified ${result.featureCount} Web feature boundary manifest(s) and shared-layer direction.\n`;
  }
  const lines = [
    `[check-feature-interfaces] FAILED with ${result.violations.length} violation(s):`,
    '',
  ];
  for (const [idx, v] of result.violations.entries()) {
    lines.push(`  ${idx + 1}. [${v.rule}] ${v.path}`);
    lines.push(`     Problem: ${v.message}`);
    lines.push(`     How to fix: ${v.fix}`);
  }
  lines.push('');
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkFeatureInterfaces();
  const report = formatFeatureInterfacesReport(result);
  if (result.ok) {
    process.stdout.write(report);
    process.exit(0);
  } else {
    process.stderr.write(report);
    process.exit(1);
  }
}
