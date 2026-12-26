#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
const EXCLUDED_DIRS = new Set(['dist', 'dist-test', 'node_modules', 'target', 'staging', '.git']);

function sortDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortDeep(value[key]);
    }
    return out;
  }
  return value;
}

function walkTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (!EXCLUDED_DIRS.has(ent.name)) walkTsFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function toOpenApiPath(daemonPath) {
  return daemonPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

export function extractDaemonHttpRoutes(repoRoot = DEFAULT_REPO_ROOT) {
  const candidateDirs = [
    path.join(repoRoot, 'packages/daemon/src/server'),
    path.join(repoRoot, 'packages/daemon/src/transport/http'),
  ];

  const routeMap = new Map();
  for (const dir of candidateDirs) {
    for (const absFile of walkTsFiles(dir)) {
      const rel = path.relative(repoRoot, absFile).replace(/\\/g, '/');
      if (rel.endsWith('.test.ts') || rel.endsWith('/static-spa.ts')) continue;

      const content = fs.readFileSync(absFile, 'utf8');
      const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

      const recordRoute = (method, routePath, handlerNode = null) => {
        if (!routePath || routePath === '/' || routePath === '/*') return;
        const m = method.toUpperCase();
        const key = `${m} ${routePath}`;
        const handlerText = handlerNode ? handlerNode.getText(sf) : '';
        const sentinel4xxOnly =
          handlerText.includes('FEATURE_NOT_IMPLEMENTED') && !/\bsendJson\s*\(\s*2\d\d\b/.test(handlerText);
        if (!routeMap.has(key)) {
          routeMap.set(key, { method: m, path: routePath, file: rel, sentinel4xxOnly });
        }
      };

      const visit = (node) => {
        if (ts.isObjectLiteralExpression(node)) {
          let methodProp = null;
          let pathProp = null;
          let handlerProp = null;
          for (const prop of node.properties) {
            if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
              if (prop.name.text === 'method') methodProp = prop.initializer;
              else if (prop.name.text === 'path') pathProp = prop.initializer;
              else if (prop.name.text === 'handler') handlerProp = prop.initializer;
            }
          }
          if (methodProp && pathProp && handlerProp && ts.isStringLiteral(pathProp)) {
            if (ts.isStringLiteral(methodProp)) {
              recordRoute(methodProp.text, pathProp.text, handlerProp);
            } else if (ts.isArrayLiteralExpression(methodProp)) {
              for (const el of methodProp.elements) {
                if (ts.isStringLiteral(el)) recordRoute(el.text, pathProp.text, handlerProp);
              }
            }
          }
        } else if (ts.isCallExpression(node) && node.arguments.length >= 2) {
          const callee = node.expression.getText(sf);
          if (
            /(?:^|\.)register(?:Authenticated|CustomAuth)?Route$/.test(callee) &&
            ts.isStringLiteral(node.arguments[1])
          ) {
            const mArg = node.arguments[0];
            const routePath = node.arguments[1].text;
            const handlerNode = node.arguments[2] ?? null;
            if (ts.isStringLiteral(mArg)) {
              recordRoute(mArg.text, routePath, handlerNode);
            } else if (ts.isArrayLiteralExpression(mArg)) {
              for (const el of mArg.elements) {
                if (ts.isStringLiteral(el)) recordRoute(el.text, routePath, handlerNode);
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };

      visit(sf);
    }
  }

  return [...routeMap.values()].sort(
    (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
  );
}

async function resolveZodV4(repoRoot) {
  const candidates = [
    path.join(repoRoot, 'packages/contracts/node_modules/zod/v4/index.js'),
    path.join(repoRoot, 'node_modules/zod/v4/index.js'),
    path.join(DEFAULT_REPO_ROOT, 'packages/contracts/node_modules/zod/v4/index.js'),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return import(pathToFileURL(cand).href);
    }
  }
  return import('zod/v4');
}

export async function generateOpenApiSnapshot(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const contractsPkgJsonPath = path.join(repoRoot, 'packages/contracts/package.json');
  const contractsDistPath =
    options.contractsDistPath ?? path.join(repoRoot, 'packages/contracts/dist/index.js');

  const pkg = fs.existsSync(contractsPkgJsonPath)
    ? JSON.parse(fs.readFileSync(contractsPkgJsonPath, 'utf8'))
    : { name: '@agent-delegate/contracts', version: '0.1.0' };

  const contractsUrl = `${pathToFileURL(contractsDistPath).href}?t=${fs.statSync(contractsDistPath).mtimeMs}`;
  const contractsMod = await import(contractsUrl);
  const z4 = await resolveZodV4(repoRoot);

  const schemaEntries = Object.entries(contractsMod)
    .filter(
      ([, val]) =>
        val !== null && typeof val === 'object' && typeof val.safeParse === 'function',
    )
    .sort(([a], [b]) => a.localeCompare(b));

  const reg = z4.registry();
  for (const [name, schema] of schemaEntries) {
    reg.add(schema, { id: name });
  }
  const rawConverted = z4.toJSONSchema(reg, { unrepresentable: 'any' });
  const rawSchemas = rawConverted.schemas ?? {};
  const schemas = {};
  for (const name of Object.keys(rawSchemas).sort()) {
    const cleaned = { ...rawSchemas[name] };
    delete cleaned.$schema;
    schemas[name] = sortDeep(cleaned);
  }

  const routes = options.routes ?? extractDaemonHttpRoutes(repoRoot);
  const pathsObj = {};
  for (const route of routes) {
    const oaPath = toOpenApiPath(route.path);
    if (!pathsObj[oaPath]) pathsObj[oaPath] = {};
    pathsObj[oaPath][route.method.toLowerCase()] = {
      operationId: `${route.method} ${route.path}`,
      responses: route.sentinel4xxOnly
        ? {
            '400': { description: '4xx client/auth rejection contract response' },
            '404': { description: 'Intentional FEATURE_NOT_IMPLEMENTED sentinel response' },
          }
        : {
            '200': { description: '2xx positive contract response' },
            '400': { description: '4xx client/auth rejection contract response' },
          },
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: pkg.name ?? '@agent-delegate/contracts',
      version: pkg.version ?? '0.1.0',
    },
    paths: sortDeep(pathsObj),
    components: {
      schemas,
    },
  };
}

export function serializeOpenApiSnapshot(snapshot) {
  const pathKeys = Object.keys(snapshot.paths ?? {}).sort();
  const schemaKeys = Object.keys(snapshot.components?.schemas ?? {}).sort();

  const lines = ['{'];
  lines.push(`  "openapi": ${JSON.stringify(snapshot.openapi)},`);
  lines.push(`  "info": ${JSON.stringify(snapshot.info)},`);

  if (pathKeys.length === 0) {
    lines.push('  "paths": {},');
  } else {
    lines.push('  "paths": {');
    pathKeys.forEach((k, idx) => {
      const comma = idx < pathKeys.length - 1 ? ',' : '';
      lines.push(`    ${JSON.stringify(k)}: ${JSON.stringify(snapshot.paths[k])}${comma}`);
    });
    lines.push('  },');
  }

  lines.push('  "components": {');
  if (schemaKeys.length === 0) {
    lines.push('    "schemas": {}');
  } else {
    lines.push('    "schemas": {');
    schemaKeys.forEach((k, idx) => {
      const comma = idx < schemaKeys.length - 1 ? ',' : '';
      lines.push(
        `      ${JSON.stringify(k)}: ${JSON.stringify(snapshot.components.schemas[k])}${comma}`,
      );
    });
    lines.push('    }');
  }
  lines.push('  }');
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

function buildRoutePathRegex(routePath) {
  const pattern = routePath
    .split('/')
    .map((seg) =>
      seg.startsWith(':')
        ? '(?:\\$\\{[^}]+\\}|:[A-Za-z0-9_]+|[^/?\\s\'"`]+)'
        : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('/');
  return new RegExp(`${pattern}(?=[?'"\`\\s),]|$)`);
}

export function collectRouteContractCoverage(repoRoot = DEFAULT_REPO_ROOT, routes = null) {
  const targetRoutes = routes ?? extractDaemonHttpRoutes(repoRoot);
  const daemonSrcDir = path.join(repoRoot, 'packages/daemon/src');
  const testFiles = walkTsFiles(daemonSrcDir).filter((f) => f.endsWith('.test.ts'));

  const coverage = new Map();
  for (const r of targetRoutes) {
    coverage.set(`${r.method} ${r.path}`, { has2xx: false, has4xx: false });
  }

  const explicitMatrixEntries = [];
  const testBlocks = [];

  for (const absTest of testFiles) {
    const rel = path.relative(repoRoot, absTest).replace(/\\/g, '/');
    const content = fs.readFileSync(absTest, 'utf8');
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

    const fileExecutesLiveHttp =
      /\bfetch\s*\(/.test(content) || /\bhttp\.request\s*\(/.test(content);
    const fileAsserts2xx = /\b20[0124]\b|res\.status\s*>=\s*200/.test(content);
    const fileAsserts4xx = /\b4(?:0[013459]|1[035]|2[29])\b|res\.status\s*>=\s*400/.test(content);

    const visit = (node) => {
      // 1. Explicit table-driven route contract entry: { method: 'GET', route: '/api/...' }
      if (ts.isObjectLiteralExpression(node)) {
        let methodText = null;
        let routeText = null;
        for (const prop of node.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            ts.isIdentifier(prop.name) &&
            ts.isStringLiteral(prop.initializer)
          ) {
            if (prop.name.text === 'method') methodText = prop.initializer.text.toUpperCase();
            else if (prop.name.text === 'route') routeText = prop.initializer.text;
          }
        }
        if (methodText && routeText && routeText.startsWith('/')) {
          explicitMatrixEntries.push({
            key: `${methodText} ${routeText}`,
            method: methodText,
            route: routeText,
            file: rel,
            executesLiveHttp: fileExecutesLiveHttp,
            asserts2xx: fileAsserts2xx,
            asserts4xx: fileAsserts4xx,
          });
        }
      }

      // 2. Individual it(...) / test(...) blocks
      if (ts.isCallExpression(node) && node.arguments.length >= 2) {
        const callee = node.expression.getText(sf);
        if (callee === 'it' || callee === 'test') {
          const fnArg = node.arguments[node.arguments.length - 1];
          if (ts.isArrowFunction(fnArg) || ts.isFunctionExpression(fnArg)) {
            testBlocks.push({
              file: rel,
              title: node.arguments[0].getText(sf),
              body: fnArg.getText(sf),
            });
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  for (const entry of explicitMatrixEntries) {
    const cov = coverage.get(entry.key);
    if (cov && entry.executesLiveHttp) {
      if (entry.asserts2xx) cov.has2xx = true;
      if (entry.asserts4xx) cov.has4xx = true;
    }
  }

  for (const r of targetRoutes) {
    const key = `${r.method} ${r.path}`;
    const cov = coverage.get(key);
    if (cov.has2xx && cov.has4xx) continue;

    const pathRe = buildRoutePathRegex(r.path);
    const methodTokenRe =
      r.method === 'GET'
        ? /(?:['"]GET['"]|\bgetJson\b|\bfetch\s*\([^,)]+\))/i
        : new RegExp(`(?:['"]${r.method}['"]${r.method === 'POST' ? '|\\bpostJson\\b' : ''})`, 'i');

    for (const block of testBlocks) {
      if (!pathRe.test(block.body)) continue;
      if (!methodTokenRe.test(block.body) && !block.title.includes(r.method)) continue;
      if (/\b20[0124]\b|\.ok\b/.test(block.body)) cov.has2xx = true;
      if (/\b4(?:0[013459]|1[035]|2[29])\b/.test(block.body)) cov.has4xx = true;
      if (cov.has2xx && cov.has4xx) break;
    }
  }

  return { coverage, explicitMatrixEntries };
}

export async function checkContracts(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const snapshotPath =
    options.snapshotPath ?? path.join(repoRoot, 'packages/contracts/openapi.snapshot.json');
  const contractsDistPath =
    options.contractsDistPath ?? path.join(repoRoot, 'packages/contracts/dist/index.js');

  const violations = [];
  const routes = extractDaemonHttpRoutes(repoRoot);
  let schemaCount = 0;

  if (!fs.existsSync(contractsDistPath)) {
    violations.push({
      rule: 'missing-contracts-dist',
      path: 'packages/contracts/dist/index.js',
      message: 'Compiled @agent-delegate/contracts dist/index.js was not found',
      fix: 'Run "pnpm --filter @agent-delegate/contracts run build" before running check-contracts.',
    });
  } else {
    const snapshot = await generateOpenApiSnapshot({
      repoRoot,
      contractsDistPath,
      routes,
    });
    schemaCount = Object.keys(snapshot.components.schemas).length;
    const expectedText = serializeOpenApiSnapshot(snapshot);

    if (options.writeSnapshot) {
      fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
      fs.writeFileSync(snapshotPath, expectedText, 'utf8');
    } else if (!fs.existsSync(snapshotPath)) {
      violations.push({
        rule: 'missing-openapi-snapshot',
        path: path.relative(repoRoot, snapshotPath).replace(/\\/g, '/'),
        message: 'Contract snapshot packages/contracts/openapi.snapshot.json is missing',
        fix: 'Generate the deterministic OpenAPI contract snapshot with "node tooling/checks/check-contracts.mjs --write" and commit it.',
      });
    } else {
      const actualText = fs.readFileSync(snapshotPath, 'utf8').replace(/\r\n/g, '\n');
      if (actualText !== expectedText) {
        violations.push({
          rule: 'openapi-snapshot-drift',
          path: path.relative(repoRoot, snapshotPath).replace(/\\/g, '/'),
          message:
            'packages/contracts/openapi.snapshot.json is out of sync with @agent-delegate/contracts Zod schemas or daemon HTTP routes',
          fix: 'Run "pnpm --filter @agent-delegate/contracts run build && node tooling/checks/check-contracts.mjs --write" and review the contract diff.',
        });
      }
    }
  }

  const { coverage, explicitMatrixEntries } = collectRouteContractCoverage(repoRoot, routes);
  const registeredKeys = new Set(routes.map((r) => `${r.method} ${r.path}`));

  for (const r of routes) {
    const key = `${r.method} ${r.path}`;
    const cov = coverage.get(key) ?? { has2xx: false, has4xx: false };
    if (!r.sentinel4xxOnly && !cov.has2xx) {
      violations.push({
        rule: 'missing-route-2xx-contract',
        path: r.file,
        message: `HTTP route "${key}" registered in ${r.file} has no 2xx positive black-box contract test`,
        fix: `Add a 2xx positive contract test for "${key}" (validating response against @agent-delegate/contracts Zod schema) in packages/daemon/src/transport/http/protocol-contracts.test.ts or the owning route test file.`,
      });
    }
    if (!cov.has4xx) {
      violations.push({
        rule: 'missing-route-4xx-contract',
        path: r.file,
        message: `HTTP route "${key}" registered in ${r.file} has no 4xx rejection black-box contract test`,
        fix: `Add a 4xx auth/validation rejection contract test for "${key}" in packages/daemon/src/transport/http/protocol-contracts.test.ts or the owning route test file.`,
      });
    }
  }

  for (const entry of explicitMatrixEntries) {
    if (!registeredKeys.has(entry.key)) {
      violations.push({
        rule: 'stale-route-contract-test',
        path: entry.file,
        message: `Route contract entry "${entry.key}" in ${entry.file} does not match any registered daemon HTTP route`,
        fix: `Remove or update the stale "${entry.key}" contract entry in ${entry.file} to match current daemon HTTP routes.`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    schemaCount,
    routeCount: routes.length,
    violations,
  };
}

export function formatContractsReport(result) {
  if (result.ok) {
    return `[check-contracts] OK: Verified ${result.schemaCount} Zod schema(s) in openapi.snapshot.json (0 drift) and 100% 2xx/4xx contract coverage across ${result.routeCount} HTTP route(s).\n`;
  }
  const lines = [
    `[check-contracts] FAILED with ${result.violations.length} contract governance violation(s):`,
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
  const writeSnapshot = process.argv.includes('--write');
  const res = await checkContracts({ writeSnapshot });
  if (writeSnapshot && res.violations.every((v) => v.rule.startsWith('missing-route-'))) {
    process.stdout.write(
      `[check-contracts] Wrote packages/contracts/openapi.snapshot.json (${res.schemaCount} schemas, ${res.routeCount} routes).\n`,
    );
  }
  const report = formatContractsReport(res);
  if (res.ok) {
    process.stdout.write(report);
    process.exit(0);
  } else {
    process.stderr.write(report);
    process.exit(1);
  }
}
