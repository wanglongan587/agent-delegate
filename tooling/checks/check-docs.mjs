#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
const DEFAULT_ADR_LOCK_PATH = path.join(SCRIPT_DIR, 'adr-body-locks.json');

const EXCLUDED_DIRS = new Set([
  '.git',
  '.cache',
  'coverage',
  'dist',
  'dist-test',
  'node_modules',
  'staging',
  'target',
]);

const ROOT_AGENTS_MAX_LINES = 75;
const MODULE_AGENTS_MAX_LINES = 30;

export function stripFencedCodeBlocks(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (match) {
      const token = match[1];
      if (!inFence) {
        inFence = true;
        fenceChar = token[0];
        fenceLen = token.length;
        out.push('');
        continue;
      }
      if (token[0] === fenceChar && token.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        out.push('');
        continue;
      }
    }
    out.push(inFence ? '' : line);
  }

  return out.join('\n');
}

export function slugifyHeading(rawHeading) {
  const cleaned = rawHeading
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[*_~]/g, '')
    .trim()
    .toLowerCase();

  return cleaned
    .replace(/[^\p{L}\p{N}\s\-_]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

export function collectMarkdownHeadings(markdown) {
  const stripped = stripFencedCodeBlocks(markdown);
  const slugs = new Set();
  const counts = new Map();

  for (const line of stripped.split('\n')) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const base = slugifyHeading(match[2]);
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }

  return slugs;
}

function collectMarkdownFiles(repoRoot) {
  const files = [];

  for (const ent of fs.readdirSync(repoRoot, { withFileTypes: true })) {
    if (ent.isFile() && ent.name.endsWith('.md')) {
      files.push(ent.name);
    }
  }

  for (const topDir of ['docs', 'packages']) {
    const absTop = path.join(repoRoot, topDir);
    if (!fs.existsSync(absTop)) continue;

    function walk(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
        if (ent.isDirectory()) {
          if (EXCLUDED_DIRS.has(ent.name) || rel === 'tooling/prototype') continue;
          walk(full);
        } else if (ent.isFile() && ent.name.endsWith('.md')) {
          files.push(rel);
        }
      }
    }

    walk(absTop);
  }

  return [...new Set(files)].sort();
}

function extractMarkdownLinks(markdown) {
  const stripped = stripFencedCodeBlocks(markdown);
  const links = [];
  const lines = stripped.split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // Replace inline 1..N-backtick code spans left-to-right EXCEPT `[`Symbol`](target)` labels
    const maskedLine = line.replace(/(`+)([^`]|`(?!\1))*?\1/g, (m, ticks, _inner, offset, str) => {
      if (ticks.length === 1) {
        const before = offset > 0 ? str[offset - 1] : '';
        const after = str.slice(offset + m.length, offset + m.length + 2);
        if (before === '[' && after === '](') {
          return m;
        }
      }
      return ' '.repeat(m.length);
    });
    const linkRe = /(!?)\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let match;
    while ((match = linkRe.exec(maskedLine)) !== null) {
      const isImage = match[1] === '!';
      const rawStart = match.index + (isImage ? 2 : 1);
      const labelEnd = line.indexOf('](', rawStart);
      const rawLabel = labelEnd >= rawStart ? line.slice(rawStart, labelEnd) : match[2];
      links.push({
        line: i + 1,
        isImage,
        label: rawLabel.trim(),
        target: match[3].trim(),
      });
    }
  }

  return links;
}

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function parseSymbolDirective(rawSpec) {
  const trimmed = rawSpec.trim();
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx <= 0) return null;
  const targetSpec = trimmed.slice(0, hashIdx);
  if (!targetSpec || /\s/.test(targetSpec)) return null;
  const rawSymList = trimmed.slice(hashIdx + 1).trim();
  if (!rawSymList) return null;
  const syms = [];
  for (const part of rawSymList.split(',')) {
    const sym = part.trim();
    if (!IDENT_RE.test(sym)) return null;
    syms.push(sym);
  }
  return { targetSpec, syms };
}

function stripInlineCodeSpans(text) {
  return text
    .replace(/\r\n/g, '\n')
    .split(/(\n[ \t]*\n)/)
    .map((chunk, idx) =>
      idx % 2 === 1
        ? chunk
        : chunk.replace(/(`+)([^`]|`(?!\1))*?\1/g, (m) => m.replace(/[^\n]/g, ' ')),
    )
    .join('');
}

export function extractAdrDecisionBody(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let idx = 0;
  while (idx < lines.length && lines[idx].trim() === '') idx += 1;
  if (idx < lines.length && /^#\s+/.test(lines[idx])) {
    idx += 1;
  }
  while (idx < lines.length) {
    const trimmed = lines[idx].trim();
    const headerDirective = /^<!--\s*@symbols:([\s\S]*?)-->$/.exec(trimmed);
    if (
      trimmed === '' ||
      /^-\s+\*\*(?:Status|Date|Deciders|Supersedes|Superseded-by)\*\*:/i.test(trimmed) ||
      (headerDirective !== null && parseSymbolDirective(headerDirective[1]) !== null)
    ) {
      idx += 1;
      continue;
    }
    break;
  }
  return lines.slice(idx).join('\n').trim();
}

function isProductionSymbolTarget(targetRel) {
  if (!targetRel || targetRel.startsWith('..') || path.isAbsolute(targetRel)) return false;
  if (!/^(?:packages|tooling|scripts)\//.test(targetRel)) return false;
  if (targetRel.startsWith('packages/test-kit/')) return false;
  const isProdBinJs = /^packages\/[^/]+\/bin\/.+\.js$/i.test(targetRel);
  if (!isProdBinJs && (!/\.(?:ts|tsx|mts|mjs|rs)$/i.test(targetRel) || targetRel.endsWith('.d.ts'))) {
    return false;
  }
  if (/\.(?:test|spec)\.[^/]+$/i.test(targetRel)) return false;
  if (/(?:^|\/)(?:__tests__|__mocks__|tests?|fixtures?)\//i.test(targetRel)) return false;
  if (/test-fixture|test-harness/i.test(targetRel)) return false;
  return true;
}

export function hashAdrDecisionBody(markdown) {
  const body = extractAdrDecisionBody(markdown);
  return crypto.createHash('sha256').update(body, 'utf8').digest('hex');
}

function resolveTsModulePath(fromDir, spec) {
  const base = path.resolve(fromDir, spec);
  const candidates = [base];
  if (/\.(?:js|mjs)$/i.test(base)) {
    const stem = base.replace(/\.(?:js|mjs)$/i, '');
    candidates.unshift(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.mjs`);
  } else if (!path.extname(base)) {
    candidates.push(
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mjs`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
      path.join(base, 'index.mjs'),
    );
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  return null;
}

function hasExportModifier(node) {
  return Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function hasDefaultModifier(node) {
  return Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
}

function extractTsBindingNames(nameNode, symbols) {
  if (ts.isIdentifier(nameNode)) {
    symbols.add(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) extractTsBindingNames(el.name, symbols);
    }
  }
}

function stripRustCommentsAndLiterals(source) {
  let out = '';
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          if (source[i] === '\n') out += '\n';
          i += 1;
        }
      }
      out += ' ';
      continue;
    }
    if ((ch === 'r' || (ch === 'b' && next === 'r')) && (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))) {
      let j = ch === 'b' ? i + 2 : i + 1;
      let hashes = 0;
      while (j < source.length && source[j] === '#') {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        j += 1;
        const closeSeq = `"${'#'.repeat(hashes)}`;
        const end = source.indexOf(closeSeq, j);
        i = end >= 0 ? end + closeSeq.length : source.length;
        out += '""';
        continue;
      }
    }
    if (ch === '"') {
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === '"') {
          i += 1;
          break;
        } else {
          if (source[i] === '\n') out += '\n';
          i += 1;
        }
      }
      out += '""';
      continue;
    }
    if (ch === "'") {
      const charLit = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'/.exec(source.slice(i));
      if (charLit) {
        i += charLit[0].length;
        out += "''";
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripRustCfgTestItems(code) {
  const cfgRe = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/g;
  let result = '';
  let cursor = 0;
  let match;
  while ((match = cfgRe.exec(code)) !== null) {
    if (match.index < cursor) continue;
    result += code.slice(cursor, match.index);
    let i = match.index + match[0].length;
    let braceDepth = 0;
    let startedBlock = false;
    while (i < code.length) {
      const c = code[i];
      if (!startedBlock && c === ';') {
        i += 1;
        break;
      }
      if (c === '{') {
        braceDepth += 1;
        startedBlock = true;
      } else if (c === '}' && startedBlock) {
        braceDepth -= 1;
        if (braceDepth === 0) {
          i += 1;
          break;
        }
      }
      i += 1;
    }
    cursor = i;
    cfgRe.lastIndex = i;
  }
  return result + code.slice(cursor);
}

export function collectExportedSymbolsFromCode(absFilePath, visited = new Set()) {
  const normalizedPath = path.resolve(absFilePath);
  if (visited.has(normalizedPath) || !fs.existsSync(normalizedPath)) {
    return new Set();
  }
  visited.add(normalizedPath);

  const ext = path.extname(normalizedPath).toLowerCase();
  const content = fs.readFileSync(normalizedPath, 'utf8');
  const symbols = new Set();

  if (ext === '.rs') {
    const prodContent = stripRustCfgTestItems(stripRustCommentsAndLiterals(content));
    const itemRe =
      /\bpub(?:\s*\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
    let m;
    while ((m = itemRe.exec(prodContent)) !== null) {
      symbols.add(m[1]);
    }
    const useRe = /\bpub\s+use\s+[^;]*?\b([A-Za-z_][A-Za-z0-9_]*)\s*;/g;
    while ((m = useRe.exec(prodContent)) !== null) {
      symbols.add(m[1]);
    }
    return symbols;
  }

  const scriptKind =
    ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.ts' || ext === '.mts' ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(normalizedPath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const dir = path.dirname(normalizedPath);

  for (const stmt of sf.statements) {
    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      hasExportModifier(stmt)
    ) {
      if (stmt.name) symbols.add(stmt.name.text);
      if (hasDefaultModifier(stmt)) symbols.add('default');
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        extractTsBindingNames(decl.name, symbols);
      }
    } else if (ts.isExportAssignment(stmt)) {
      symbols.add('default');
    } else if (ts.isExportDeclaration(stmt)) {
      const moduleSpec =
        stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
          ? stmt.moduleSpecifier.text
          : null;

      if (!stmt.exportClause && moduleSpec && moduleSpec.startsWith('.')) {
        const targetFile = resolveTsModulePath(dir, moduleSpec);
        if (targetFile) {
          for (const sym of collectExportedSymbolsFromCode(targetFile, visited)) {
            symbols.add(sym);
          }
        }
      } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          symbols.add(el.name.text);
        }
      } else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) {
        symbols.add(stmt.exportClause.name.text);
      }
    }
  }

  return symbols;
}

export function parseGlossaryAvoidTerms(glossaryMarkdown) {
  const avoidTerms = [];
  for (const line of glossaryMarkdown.replace(/\r\n/g, '\n').split('\n')) {
    const match = /^_Avoid_:\s*(.+)$/.exec(line.trim());
    if (!match) continue;
    for (const raw of match[1].split(/[,，]/)) {
      const term = raw.trim();
      if (term.length >= 2) {
        avoidTerms.push(term);
      }
    }
  }
  return [...new Set(avoidTerms)];
}

export function computeCurrentAdrLocks(repoRoot = DEFAULT_REPO_ROOT) {
  const adrDir = path.join(repoRoot, 'docs/adr');
  const locks = {};
  if (!fs.existsSync(adrDir)) return locks;

  const files = fs
    .readdirSync(adrDir)
    .filter((f) => /^\d{4}-.*\.md$/.test(f))
    .sort();
  for (const file of files) {
    const rel = `docs/adr/${file}`;
    const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    locks[rel] = hashAdrDecisionBody(content);
  }
  return locks;
}

export function checkDocs(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const adrLockPath =
    options.adrLockPath !== undefined
      ? options.adrLockPath
      : fs.existsSync(path.join(repoRoot, 'tooling/checks/adr-body-locks.json'))
        ? path.join(repoRoot, 'tooling/checks/adr-body-locks.json')
        : repoRoot === DEFAULT_REPO_ROOT
          ? DEFAULT_ADR_LOCK_PATH
          : null;

  const violations = [];
  const mdFiles = collectMarkdownFiles(repoRoot);
  const headingsCache = new Map();
  const exportsCache = new Map();

  const getHeadings = (absPath) => {
    const key = path.resolve(absPath);
    if (!headingsCache.has(key)) {
      headingsCache.set(key, collectMarkdownHeadings(fs.readFileSync(key, 'utf8')));
    }
    return headingsCache.get(key);
  };

  const getExports = (absPath) => {
    const key = path.resolve(absPath);
    if (!exportsCache.has(key)) {
      exportsCache.set(key, collectExportedSymbolsFromCode(key));
    }
    return exportsCache.get(key);
  };

  // 1. AGENTS.md concise line-budget guard (Plan §5.5.1 <=75 lines root, §5.5.2 <=30 lines nested)
  for (const rel of mdFiles) {
    if (rel === 'AGENTS.md') {
      const lineCount = fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n').trimEnd().split('\n').length;
      if (lineCount > ROOT_AGENTS_MAX_LINES) {
        violations.push({
          rule: 'agents-md-line-budget',
          path: rel,
          message: `Root AGENTS.md is ${lineCount} lines (hard limit <= ${ROOT_AGENTS_MAX_LINES})`,
          fix: `Keep root AGENTS.md as a <=${ROOT_AGENTS_MAX_LINES}-line navigation map and move detailed guides into ARCHITECTURE.md or docs/.`,
        });
      }
    } else if (rel.startsWith('packages/') && path.basename(rel) === 'AGENTS.md') {
      const lineCount = fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n').trimEnd().split('\n').length;
      if (lineCount > MODULE_AGENTS_MAX_LINES) {
        violations.push({
          rule: 'micro-agents-md-line-budget',
          path: rel,
          message: `Nested ${rel} is ${lineCount} lines (hard limit <= ${MODULE_AGENTS_MAX_LINES})`,
          fix: `Trim ${rel} to <=${MODULE_AGENTS_MAX_LINES} lines covering only non-inferable platform/module landmines.`,
        });
      }
    }
  }

  // 2. Internal relative links, heading anchors & explicit code symbol liveness
  let checkedLinks = 0;
  let checkedSymbols = 0;
  const liveProdSymbolsByFile = new Map();

  for (const rel of mdFiles) {
    const absMd = path.join(repoRoot, rel);
    const mdDir = path.dirname(absMd);
    const content = fs.readFileSync(absMd, 'utf8');
    const links = extractMarkdownLinks(content);

    for (const link of links) {
      if (/^(?:https?:|mailto:|data:|tel:)/i.test(link.target)) {
        continue;
      }
      checkedLinks += 1;
      const withoutQuery = link.target.split('?')[0];
      const hashIdx = withoutQuery.indexOf('#');
      const relPart = hashIdx >= 0 ? withoutQuery.slice(0, hashIdx) : withoutQuery;
      const anchorPart = hashIdx >= 0 ? decodeURIComponent(withoutQuery.slice(hashIdx + 1)) : '';

      const resolvedTarget = relPart ? path.resolve(mdDir, relPart) : absMd;
      const relToRoot = path.relative(repoRoot, resolvedTarget).replace(/\\/g, '/');

      if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
        violations.push({
          rule: 'link-escapes-repo',
          path: `${rel}:${link.line}`,
          message: `Link "${link.target}" escapes repository root`,
          fix: `Update "${link.target}" in ${rel}:${link.line} to a valid repository-internal relative path.`,
        });
        continue;
      }

      if (!fs.existsSync(resolvedTarget)) {
        violations.push({
          rule: 'dead-internal-link',
          path: `${rel}:${link.line}`,
          message: `Broken internal link "${link.target}" -> "${relToRoot}" does not exist`,
          fix: `Update or remove the broken relative link "${link.target}" at ${rel}:${link.line}.`,
        });
        continue;
      }

      if (anchorPart && fs.statSync(resolvedTarget).isFile() && resolvedTarget.endsWith('.md')) {
        const slugs = getHeadings(resolvedTarget);
        const normalizedAnchor = anchorPart.toLowerCase();
        if (!slugs.has(normalizedAnchor)) {
          violations.push({
            rule: 'dead-heading-anchor',
            path: `${rel}:${link.line}`,
            message: `Broken heading anchor "#${anchorPart}" in link "${link.target}" (target ${relToRoot})`,
            fix: `Point "#${anchorPart}" at ${rel}:${link.line} to an existing heading slug in ${relToRoot}.`,
          });
        }
      }

      // Explicit code symbol liveness: [`SymbolName`](path/to/code.ts)
      const backtickSym = /^`([A-Za-z_$][A-Za-z0-9_$]*)`$/.exec(link.label);
      if (
        backtickSym &&
        fs.statSync(resolvedTarget).isFile() &&
        /\.(?:ts|tsx|mts|mjs|rs)$/i.test(resolvedTarget)
      ) {
        checkedSymbols += 1;
        const symbolName = backtickSym[1];
        const exported = getExports(resolvedTarget);
        if (!exported.has(symbolName)) {
          violations.push({
            rule: 'dead-code-symbol-reference',
            path: `${rel}:${link.line}`,
            message: `Referenced code symbol "${symbolName}" is not exported by ${relToRoot}`,
            fix: `Update [\`${symbolName}\`](${link.target}) at ${rel}:${link.line} to match the current exported symbol name in ${relToRoot}.`,
          });
        }
      }
    }

    // Also support <!-- @symbols: relative/path.ts#SymA,SymB --> directives (outside fenced and inline code)
    const strippedForDirectives = stripInlineCodeSpans(stripFencedCodeBlocks(content));
    const directiveRe = /<!--\s*@symbols:([\s\S]*?)-->/g;
    let dm;
    while ((dm = directiveRe.exec(strippedForDirectives)) !== null) {
      const rawSpec = dm[1].trim();
      const parsedDirective = parseSymbolDirective(rawSpec);
      if (!parsedDirective) {
        violations.push({
          rule: 'invalid-symbol-directive',
          path: rel,
          message: `Malformed @symbols directive "<!-- @symbols: ${rawSpec} -->" (expected "<relative-path>#<ExportedSymbol>[,<ExportedSymbol2>]")`,
          fix: `Format the directive in ${rel} as "<!-- @symbols: <relative-path>#<ExportedSymbol>[,<ExportedSymbol2>] -->".`,
        });
        continue;
      }
      const { targetSpec, syms } = parsedDirective;
      const targetFile = path.resolve(mdDir, targetSpec);
      const targetRel = path.relative(repoRoot, targetFile).replace(/\\/g, '/');
      if (targetRel.startsWith('..') || path.isAbsolute(targetRel)) {
        violations.push({
          rule: 'link-escapes-repo',
          path: rel,
          message: `@symbols target "${targetSpec}" escapes repository root`,
          fix: `Point <!-- @symbols: ${targetSpec}#... --> in ${rel} to a repository-internal production source module.`,
        });
        continue;
      }
      if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
        violations.push({
          rule: 'dead-code-symbol-reference',
          path: rel,
          message: `@symbols target file "${targetSpec}" (${targetRel}) does not exist`,
          fix: `Point <!-- @symbols: ${targetSpec}#... --> in ${rel} to an existing source module.`,
        });
        continue;
      }
      const isProdTarget = isProductionSymbolTarget(targetRel);
      if (!isProdTarget) {
        violations.push({
          rule: 'non-production-symbol-reference',
          path: rel,
          message: `@symbols target "${targetRel}" is not a production code module (tests, test-kit, declarations, and non-code files are excluded)`,
          fix: `Point <!-- @symbols: ${targetSpec}#... --> in ${rel} to a live production module under packages/ (excluding test-kit/tests), tooling/, or scripts/.`,
        });
        continue;
      }
      const exported = getExports(targetFile);
      for (const sym of syms) {
        checkedSymbols += 1;
        if (!exported.has(sym)) {
          violations.push({
            rule: 'dead-code-symbol-reference',
            path: rel,
            message: `@symbols symbol "${sym}" is not exported by ${targetRel}`,
            fix: `Update <!-- @symbols: ${targetSpec}#... --> in ${rel} to list only live exported symbols of ${targetRel}.`,
          });
        } else {
          liveProdSymbolsByFile.set(rel, (liveProdSymbolsByFile.get(rel) ?? 0) + 1);
        }
      }
    }
  }

  // 3. docs/ 100% indexed in docs/README.md
  const docsDir = path.join(repoRoot, 'docs');
  if (fs.existsSync(docsDir)) {
    const docsReadmePath = path.join(docsDir, 'README.md');
    if (!fs.existsSync(docsReadmePath)) {
      violations.push({
        rule: 'missing-docs-index',
        path: 'docs/README.md',
        message: 'Missing authoritative index file docs/README.md',
        fix: 'Create docs/README.md indexing every Markdown document under docs/.',
      });
    } else {
      const indexLinks = extractMarkdownLinks(fs.readFileSync(docsReadmePath, 'utf8'));
      const indexedRelPaths = new Set();
      for (const link of indexLinks) {
        if (/^(?:https?:|mailto:)/i.test(link.target)) continue;
        const relPart = link.target.split('?')[0].split('#')[0];
        if (!relPart) continue;
        const resolved = path.resolve(docsDir, relPart);
        indexedRelPaths.add(path.relative(repoRoot, resolved).replace(/\\/g, '/'));
      }

      for (const rel of mdFiles) {
        if (!rel.startsWith('docs/') || rel === 'docs/README.md') continue;
        if (!indexedRelPaths.has(rel)) {
          violations.push({
            rule: 'unindexed-doc-file',
            path: rel,
            message: `Documentation file "${rel}" is not indexed in docs/README.md`,
            fix: `Add a relative link to "${rel.slice('docs/'.length)}" in docs/README.md (or delete the orphan doc).`,
          });
        }
      }
    }
  }

  // 4. MADR metadata & Accepted body immutability
  let lockedBodies = options.lockedAdrBodies ?? null;
  if (!lockedBodies && adrLockPath && fs.existsSync(adrLockPath)) {
    const parsed = JSON.parse(fs.readFileSync(adrLockPath, 'utf8'));
    lockedBodies = parsed.adrBodySha256 ?? {};
  }

  const adrFiles = mdFiles.filter((f) => /^docs\/adr\/\d{4}-.*\.md$/.test(f));
  for (const rel of adrFiles) {
    const absAdr = path.join(repoRoot, rel);
    const content = fs.readFileSync(absAdr, 'utf8').replace(/\r\n/g, '\n');

    if (!/^#\s+\S+/m.test(content)) {
      violations.push({
        rule: 'adr-missing-title',
        path: rel,
        message: `ADR "${rel}" is missing a top-level "# Title" heading`,
        fix: `Add a clear "# <Decision Title>" heading at line 1 of ${rel}.`,
      });
    }

    const statusMatch = /^-\s+\*\*Status\*\*:\s*(.+)$/m.exec(content);
    const dateMatch = /^-\s+\*\*Date\*\*:\s*(\d{4}-\d{2}-\d{2})\b/m.exec(content);

    if (!statusMatch) {
      violations.push({
        rule: 'adr-missing-metadata',
        path: rel,
        message: `ADR "${rel}" is missing "- **Status**: <Accepted | Proposed | Superseded by ...>"`,
        fix: `Add standard MADR "- **Status**: Accepted" and "- **Date**: YYYY-MM-DD" metadata lines under the title in ${rel}.`,
      });
    } else {
      const statusVal = statusMatch[1].trim();
      if (!/^(?:Accepted|Proposed|Deprecated|Superseded by\b)/i.test(statusVal)) {
        violations.push({
          rule: 'adr-invalid-status',
          path: rel,
          message: `ADR "${rel}" has non-standard Status "${statusVal}"`,
          fix: `Use one of: "Accepted", "Proposed", "Deprecated", or "Superseded by [ADR NNNN](./NNNN-...)".`,
        });
      }
      if (/^Superseded by\b/i.test(statusVal) && !/\[ADR\s+\d{4}\]\(\.\/\d{4}-[^)]+\.md\)/.test(statusVal)) {
        violations.push({
          rule: 'adr-superseded-missing-link',
          path: rel,
          message: `Superseded ADR "${rel}" Status must link to superseding ADR(s)`,
          fix: `Format Status in ${rel} as: "- **Status**: Superseded by [ADR NNNN](./NNNN-slug.md)".`,
        });
      }
      if (/^Accepted\b/i.test(statusVal) && (liveProdSymbolsByFile.get(rel) ?? 0) < 1) {
        violations.push({
          rule: 'adr-missing-live-symbols',
          path: rel,
          message: `Accepted ADR "${rel}" must assert at least one live production exported symbol via <!-- @symbols: ... -->`,
          fix: `Add "<!-- @symbols: ../../packages/<pkg>/src/<module>.ts#<ExportedSymbol> -->" right below "- **Date**: ..." in ${rel} (or mark the ADR "Superseded by [ADR NNNN](./NNNN-...)" if its code was retired).`,
        });
      }
    }

    if (!dateMatch) {
      violations.push({
        rule: 'adr-missing-metadata',
        path: rel,
        message: `ADR "${rel}" is missing "- **Date**: YYYY-MM-DD"`,
        fix: `Add "- **Date**: YYYY-MM-DD" right below "- **Status**: ..." in ${rel}.`,
      });
    }

    if (lockedBodies) {
      const actualHash = hashAdrDecisionBody(content);
      const expectedHash = lockedBodies[rel];
      const statusVal = statusMatch?.[1]?.trim() ?? '';
      if (expectedHash && actualHash !== expectedHash) {
        violations.push({
          rule: 'adr-accepted-body-tampered',
          path: rel,
          message: `Decision body of locked ADR "${rel}" was modified after acceptance`,
          fix: `Revert body edits to ${rel}; Accepted ADRs are append-only historical records. To change a decision, add a new ADR file and update only "- **Status**: Superseded by [ADR NNNN](./NNNN-...)".`,
        });
      } else if (!expectedHash && /^(?:Accepted|Superseded by)\b/i.test(statusVal)) {
        violations.push({
          rule: 'adr-unlocked-accepted',
          path: rel,
          message: `Accepted ADR "${rel}" is not yet recorded in tooling/checks/adr-body-locks.json`,
          fix: 'Run "node tooling/checks/check-docs.mjs --write-adr-locks" to record the initial immutable body hash for the new ADR.',
        });
      }
    }
  }

  // 5. GLOSSARY.md Avoid terms forbidden in contract definitions
  const glossaryPath = path.join(repoRoot, 'GLOSSARY.md');
  if (fs.existsSync(glossaryPath)) {
    const avoidTerms = parseGlossaryAvoidTerms(fs.readFileSync(glossaryPath, 'utf8'));
    for (const contractPkg of ['packages/contracts/src']) {
      const absSrc = path.join(repoRoot, contractPkg);
      if (!fs.existsSync(absSrc)) continue;

      function walkContracts(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            walkContracts(full);
          } else if (ent.isFile() && ent.name.endsWith('.ts') && !ent.name.endsWith('.test.ts')) {
            const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
            const text = fs.readFileSync(full, 'utf8');
            for (const avoid of avoidTerms) {
              if (text.includes(avoid)) {
                violations.push({
                  rule: 'glossary-avoid-term-in-contracts',
                  path: rel,
                  message: `Contract file "${rel}" contains GLOSSARY.md forbidden Avoid term "${avoid}"`,
                  fix: `Replace "${avoid}" in ${rel} with the canonical domain term defined in GLOSSARY.md.`,
                });
              }
            }
          }
        }
      }

      walkContracts(absSrc);
    }
  }

  return {
    ok: violations.length === 0,
    checkedFiles: mdFiles.length,
    checkedLinks,
    checkedSymbols,
    adrCount: adrFiles.length,
    violations,
  };
}

export function formatDocsReport(result) {
  if (result.ok) {
    return `[check-docs] OK: Verified ${result.checkedFiles} Markdown file(s), ${result.checkedLinks} internal link(s), ${result.checkedSymbols} live code symbol(s), and ${result.adrCount} MADR record(s).\n`;
  }
  const lines = [
    `[check-docs] FAILED with ${result.violations.length} documentation governance violation(s):`,
  ];
  for (const v of result.violations) {
    lines.push(`  - [${v.rule}] ${v.path}: ${v.message}`);
    lines.push(`    How to fix: ${v.fix}`);
  }
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--write-adr-locks')) {
    const locks = computeCurrentAdrLocks(DEFAULT_REPO_ROOT);
    fs.writeFileSync(
      DEFAULT_ADR_LOCK_PATH,
      `${JSON.stringify({ adrBodySha256: locks }, null, 2)}\n`,
      'utf8',
    );
    process.stdout.write(
      `[check-docs] Wrote ${Object.keys(locks).length} ADR body lock(s) to ${path.relative(DEFAULT_REPO_ROOT, DEFAULT_ADR_LOCK_PATH)}.\n`,
    );
    process.exit(0);
  }

  const res = checkDocs();
  const report = formatDocsReport(res);
  if (res.ok) {
    process.stdout.write(report);
    process.exit(0);
  } else {
    process.stderr.write(report);
    process.exit(1);
  }
}
