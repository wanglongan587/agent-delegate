#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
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
const LESSONS_MD_MAX_LINES = 100;
const MODULE_AGENTS_MAX_LINES = 30;
const MODULE_README_MAX_LINES = 60;
const MODULE_README_REQUIRED_SECTIONS = ['职责', '非职责', '核心不变量'];

function listSubdirs(absDir) {
  if (!fs.existsSync(absDir)) return [];
  return fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !EXCLUDED_DIRS.has(e.name))
    .map((e) => e.name)
    .sort();
}

function collectDepcruiseRulePatterns(depcruisePath) {
  const require = createRequire(import.meta.url);
  const resolved = path.resolve(depcruisePath);
  delete require.cache[resolved];
  const cfg = require(resolved);
  const patterns = [];
  for (const rule of [...(cfg?.forbidden ?? []), ...(cfg?.allowed ?? [])]) {
    for (const side of [rule?.from, rule?.to]) {
      if (typeof side?.path === 'string') patterns.push(side.path);
      if (typeof side?.pathNot === 'string') patterns.push(side.pathNot);
    }
  }
  return patterns.join('\n');
}

function splitBlockquotePrefix(line) {
  let idx = 0;
  let quoteDepth = 0;
  while (idx < line.length) {
    let spaces = 0;
    while (idx + spaces < line.length && line[idx + spaces] === ' ' && spaces < 3) {
      spaces += 1;
    }
    if (line[idx + spaces] === '>') {
      quoteDepth += 1;
      idx += spaces + 1;
      if (line[idx] === ' ') idx += 1;
    } else {
      break;
    }
  }
  return { quoteDepth, rest: line.slice(idx) };
}

function stripLeadingBlockquoteMarkers(line, count) {
  let idx = 0;
  let stripped = 0;
  while (stripped < count && idx < line.length) {
    let spaces = 0;
    while (idx + spaces < line.length && line[idx + spaces] === ' ' && spaces < 3) {
      spaces += 1;
    }
    if (line[idx + spaces] === '>') {
      stripped += 1;
      idx += spaces + 1;
      if (line[idx] === ' ') idx += 1;
    } else {
      return null;
    }
  }
  return stripped === count ? line.slice(idx) : null;
}

export function stripFencedCodeBlocks(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceQuoteDepth = 0;

  for (const line of lines) {
    if (inFence) {
      const inner =
        fenceQuoteDepth > 0 ? stripLeadingBlockquoteMarkers(line, fenceQuoteDepth) : line;
      if (inner === null) {
        // Closing the enclosing blockquote terminates any fenced code block inside it.
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        fenceQuoteDepth = 0;
      } else {
        const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(inner);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          inFence = false;
          fenceChar = '';
          fenceLen = 0;
          fenceQuoteDepth = 0;
        }
        out.push('');
        continue;
      }
    }

    const { quoteDepth, rest } = splitBlockquotePrefix(line);
    const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(rest);
    if (openMatch) {
      const token = openMatch[1];
      const infoString = openMatch[2];
      // Per CommonMark §4.5, backtick fence info strings cannot contain backticks.
      if (token[0] !== '`' || !infoString.includes('`')) {
        inFence = true;
        fenceChar = token[0];
        fenceLen = token.length;
        fenceQuoteDepth = quoteDepth;
        out.push('');
        continue;
      }
    }
    out.push(line);
  }

  return out.join('\n');
}

function stripIndentedCodeBlocks(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let canStartIndentedCode = true;
  let inIndentedCode = false;
  let prevQuoteDepth = 0;

  for (const line of lines) {
    const { quoteDepth, rest } = splitBlockquotePrefix(line);
    if (quoteDepth !== prevQuoteDepth) {
      canStartIndentedCode = true;
      inIndentedCode = false;
      prevQuoteDepth = quoteDepth;
    }

    if (/^[ \t]*$/.test(rest)) {
      out.push(line);
      canStartIndentedCode = true;
      continue;
    }

    if (/^(?:[ ]{4}|[ ]{0,3}\t)/.test(rest)) {
      if (inIndentedCode || canStartIndentedCode) {
        inIndentedCode = true;
        out.push('');
        continue;
      }
      out.push(line);
      canStartIndentedCode = false;
      continue;
    }

    inIndentedCode = false;
    out.push(line);
    canStartIndentedCode =
      /^[ ]{0,3}#{1,6}(?:\s|$)/.test(rest) || /^[ ]{0,3}(?:[-*_][ \t]*){3,}$/.test(rest);
  }

  return out.join('\n');
}

const ASCII_PUNCT_RE = /^[!-/:-@[-`{-~]$/;

function maskInlineCodeSpans(text, { preserveBacktickLinkLabels = false, maskChar = ' ' } = {}) {
  return text
    .replace(/\r\n/g, '\n')
    .split(/(\n[ \t]*\n)/)
    .map((chunk, idx) => {
      if (idx % 2 === 1) return chunk;
      let out = '';
      let i = 0;
      while (i < chunk.length) {
        // CommonMark §2.4/§6.1: backslash-escaped ASCII punctuation outside a code span
        // (including `\`` and `\\`) is literal and cannot open a code span.
        if (chunk[i] === '\\' && i + 1 < chunk.length && ASCII_PUNCT_RE.test(chunk[i + 1])) {
          out += chunk.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (chunk[i] !== '`') {
          out += chunk[i];
          i += 1;
          continue;
        }
        let openEnd = i;
        while (openEnd < chunk.length && chunk[openEnd] === '`') openEnd += 1;
        const openLen = openEnd - i;

        let closeStart = -1;
        let closeEnd = -1;
        let k = openEnd;
        while (k < chunk.length) {
          if (chunk[k] === '`') {
            let runEnd = k;
            while (runEnd < chunk.length && chunk[runEnd] === '`') runEnd += 1;
            if (runEnd - k === openLen) {
              closeStart = k;
              closeEnd = runEnd;
              break;
            }
            k = runEnd;
          } else {
            k += 1;
          }
        }

        if (closeStart === -1) {
          out += chunk.slice(i, openEnd);
          i = openEnd;
          continue;
        }

        const span = chunk.slice(i, closeEnd);
        if (
          preserveBacktickLinkLabels &&
          openLen === 1 &&
          !span.includes('\n') &&
          i > 0 &&
          chunk[i - 1] === '[' &&
          chunk.slice(closeEnd, closeEnd + 2) === ']('
        ) {
          out += span;
        } else {
          out += span.replace(/[^\n]/g, maskChar);
        }
        i = closeEnd;
      }
      return out;
    })
    .join('');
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
  const masked = maskInlineCodeSpans(stripped, { preserveBacktickLinkLabels: true });
  const links = [];
  const rawLines = stripped.split('\n');
  const maskedLines = masked.split('\n');

  for (let i = 0; i < maskedLines.length; i += 1) {
    const line = rawLines[i];
    const maskedLine = maskedLines[i];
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
const STANDALONE_SYMBOL_DIRECTIVE_LINE_RE = /^[ ]{0,3}<!--\s*@symbols:([^\r\n]*?)-->[ \t]*$/;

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

function parseStandaloneSymbolDirectiveLine(line) {
  const match = STANDALONE_SYMBOL_DIRECTIVE_LINE_RE.exec(line);
  if (!match || match[1].includes('-->')) return null;
  return parseSymbolDirective(match[1]);
}

function extractSymbolDirectives(markdown) {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  const masked = maskInlineCodeSpans(stripIndentedCodeBlocks(stripFencedCodeBlocks(normalized)), {
    maskChar: '_',
  });
  const directiveRe = /<!--\s*@symbols:([\s\S]*?)-->/g;
  const directives = [];
  let match;

  while ((match = directiveRe.exec(masked)) !== null) {
    const startIdx = match.index;
    const endIdx = startIdx + match[0].length;
    const lineStart = masked.lastIndexOf('\n', startIdx - 1) + 1;
    const nextNewline = masked.indexOf('\n', startIdx);
    const lineEnd = nextNewline === -1 ? masked.length : nextNewline;
    const lineNum = masked.slice(0, lineStart).split('\n').length;
    const raw = match[1].trim();
    const isSingleLine = !match[0].includes('\n') && endIdx <= lineEnd;
    const rawLine = rawLines[lineNum - 1] ?? '';
    const parsed = isSingleLine ? parseStandaloneSymbolDirectiveLine(rawLine) : null;

    if (parsed) {
      directives.push({
        valid: true,
        line: lineNum,
        raw,
        targetSpec: parsed.targetSpec,
        syms: parsed.syms,
      });
    } else {
      directives.push({
        valid: false,
        line: lineNum,
        raw,
      });
    }
  }

  return directives;
}

function parseAdrStatus(statusVal) {
  const trimmed = statusVal.trim();
  if (/^Accepted(?:\s+\(.+\))?$/i.test(trimmed)) return { kind: 'accepted', raw: trimmed };
  if (/^Proposed(?:\s+\(.+\))?$/i.test(trimmed)) return { kind: 'proposed', raw: trimmed };
  if (/^Deprecated(?:\s+\(.+\))?$/i.test(trimmed)) return { kind: 'deprecated', raw: trimmed };
  if (/^Superseded\s+by\s+.+$/i.test(trimmed)) return { kind: 'superseded', raw: trimmed };
  return null;
}

function parseAdrDocument(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let idx = 0;
  let title = null;
  let statusRaw = null;
  let dateRaw = null;

  while (idx < lines.length && lines[idx].trim() === '') idx += 1;
  if (idx < lines.length) {
    const titleMatch = /^#\s+(\S.*)$/.exec(lines[idx]);
    if (titleMatch) {
      title = titleMatch[1].trim();
      idx += 1;
    } else if (/^#\s+/.test(lines[idx])) {
      idx += 1;
    }
  }

  while (idx < lines.length) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (trimmed === '') {
      idx += 1;
      continue;
    }
    const metaMatch =
      /^[ ]{0,3}-\s+\*\*(Status|Date|Deciders|Supersedes|Superseded-by)\*\*:\s*(.*)$/i.exec(line);
    if (metaMatch) {
      const key = metaMatch[1].toLowerCase();
      const val = metaMatch[2].trim();
      if (key === 'status' && statusRaw === null && val.length > 0) {
        statusRaw = val;
      } else if (key === 'date' && dateRaw === null) {
        const dMatch = /^(\d{4}-\d{2}-\d{2})\b/.exec(val);
        if (dMatch) dateRaw = dMatch[1];
      }
      idx += 1;
      continue;
    }
    if (parseStandaloneSymbolDirectiveLine(line) !== null) {
      idx += 1;
      continue;
    }
    break;
  }

  return {
    title,
    statusRaw,
    dateRaw,
    body: lines.slice(idx).join('\n').trim(),
  };
}

export function extractAdrDecisionBody(markdown) {
  return parseAdrDocument(markdown).body;
}

function isProductionSymbolTarget(targetRel) {
  if (!targetRel || targetRel.startsWith('..') || path.isAbsolute(targetRel)) return false;
  if (!/^(?:packages|tooling|scripts)\//.test(targetRel)) return false;
  if (targetRel.startsWith('packages/test-kit/')) return false;
  const isProdBinJs = /^packages\/[^/]+\/bin\/.+\.js$/i.test(targetRel);
  if (
    !isProdBinJs &&
    (!/\.(?:ts|tsx|mts|mjs|rs)$/i.test(targetRel) || targetRel.endsWith('.d.ts'))
  ) {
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
  if (/\.(?:[cm]?js|jsx)$/i.test(base)) {
    const stem = base.replace(/\.(?:[cm]?js|jsx)$/i, '');
    candidates.unshift(
      `${stem}.ts`,
      `${stem}.tsx`,
      `${stem}.mts`,
      `${stem}.cts`,
      `${stem}.mjs`,
      `${stem}.cjs`,
      `${stem}.jsx`,
    );
  } else if (!path.extname(base)) {
    candidates.push(
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mts`,
      `${base}.cts`,
      `${base}.mjs`,
      `${base}.cjs`,
      `${base}.jsx`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
      path.join(base, 'index.mts'),
      path.join(base, 'index.cts'),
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
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function hasDefaultModifier(node) {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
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
  for (let i = 0; i < source.length;) {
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
    // Raw string literals: r"...", r#"..."#, br"...", br#"..."#, cr"...", cr#"..."#
    if (
      (ch === 'r' || ((ch === 'b' || ch === 'c') && next === 'r')) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))
    ) {
      let j = ch === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (j < source.length && source[j] === '#') {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        j += 1;
        const closeSeq = `"${'#'.repeat(hashes)}`;
        const end = source.indexOf(closeSeq, j);
        const bodyEnd = end >= 0 ? end : source.length;
        let newlines = '';
        for (let k = j; k < bodyEnd; k += 1) {
          if (source[k] === '\n') newlines += '\n';
        }
        i = end >= 0 ? end + closeSeq.length : source.length;
        out += `""${newlines}`;
        continue;
      }
    }
    // Byte / C-string / normal string literals: b"...", c"...", "..."
    if (
      ch === '"' ||
      ((ch === 'b' || ch === 'c') &&
        next === '"' &&
        (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1])))
    ) {
      i += ch === '"' ? 1 : 2;
      let newlines = '';
      while (i < source.length) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') newlines += '\n';
          i += 2;
        } else if (source[i] === '"') {
          i += 1;
          break;
        } else {
          if (source[i] === '\n') newlines += '\n';
          i += 1;
        }
      }
      out += `""${newlines}`;
      continue;
    }
    // Byte char literal b'x' or normal char literal 'x' (without breaking lifetimes like 'static)
    if (
      (ch === 'b' && next === "'" && (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))) ||
      ch === "'"
    ) {
      const start = ch === 'b' ? i + 1 : i;
      const charLit = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'/.exec(
        source.slice(start),
      );
      if (charLit) {
        i = start + charLit[0].length;
        out += "''";
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function tokenizeRustCfg(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ',' || ch === '=') {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < expr.length && expr[j] !== '"') {
        if (expr[j] === '\\') j += 2;
        else j += 1;
      }
      tokens.push({ type: 'str', value: expr.slice(i, j + 1) });
      i = j + 1;
      continue;
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_:]*/.exec(expr.slice(i));
    if (ident) {
      tokens.push({ type: 'ident', value: ident[0] });
      i += ident[0].length;
      continue;
    }
    return null;
  }
  return tokens;
}

/**
 * Evaluates a Rust `cfg(...)` predicate in Kleene 3-valued logic under production compilation
 * (`test = false`, every non-test predicate = `unknown`).
 * Returns `'false'` iff the item is unreachable in every non-test build.
 */
function evalRustCfgForProd(expr) {
  const tokens = tokenizeRustCfg(expr);
  if (!tokens || tokens.length === 0) return 'unknown';
  let pos = 0;

  function parsePredicate() {
    const tok = tokens[pos];
    if (!tok || tok.type !== 'ident') return null;
    pos += 1;
    const name = tok.value;

    if (tokens[pos]?.type === '(') {
      pos += 1;
      const args = [];
      while (pos < tokens.length && tokens[pos].type !== ')') {
        const child = parsePredicate();
        if (child === null) return null;
        args.push(child);
        if (tokens[pos]?.type === ',') {
          pos += 1;
        } else {
          break;
        }
      }
      if (tokens[pos]?.type !== ')') return null;
      pos += 1;

      if (name === 'not') {
        if (args.length !== 1) return null;
        if (args[0] === 'false') return 'true';
        if (args[0] === 'true') return 'false';
        return 'unknown';
      }
      if (name === 'all') {
        if (args.includes('false')) return 'false';
        if (args.every((v) => v === 'true')) return 'true';
        return 'unknown';
      }
      if (name === 'any') {
        if (args.includes('true')) return 'true';
        if (args.every((v) => v === 'false')) return 'false';
        return 'unknown';
      }
      return 'unknown';
    }

    if (tokens[pos]?.type === '=') {
      pos += 1;
      if (!tokens[pos] || (tokens[pos].type !== 'str' && tokens[pos].type !== 'ident')) {
        return null;
      }
      pos += 1;
      return 'unknown';
    }

    if (name === 'test') return 'false';
    if (name === 'true') return 'true';
    if (name === 'false') return 'false';
    return 'unknown';
  }

  const val = parsePredicate();
  if (val === null || pos !== tokens.length) return 'unknown';
  return val;
}

function readBalancedBracket(code, openBracketIdx) {
  let depth = 0;
  for (let i = openBracketIdx; i < code.length; i += 1) {
    if (code[i] === '[') depth += 1;
    else if (code[i] === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isTestOnlyRustAttribute(rawAttrInner) {
  const trimmed = rawAttrInner.trim();
  if (/^(?:::)?(?:[A-Za-z_][A-Za-z0-9_]*::)*cfg\s*\(/.test(trimmed) && trimmed.endsWith(')')) {
    const openParen = trimmed.indexOf('(');
    const innerExpr = trimmed.slice(openParen + 1, -1);
    return evalRustCfgForProd(innerExpr) === 'false';
  }
  if (/^(?:::)?(?:[A-Za-z_][A-Za-z0-9_]*::)*test(?:\s*\([\s\S]*\))?$/.test(trimmed)) {
    return true;
  }
  return false;
}

function isSemicolonOnlyRustItemStart(slice) {
  let rest = slice.trimStart();
  if (/^pub\b/.test(rest)) {
    rest = rest.slice(3).trimStart();
    if (rest.startsWith('(')) {
      let depth = 0;
      let i = 0;
      for (; i < rest.length; i += 1) {
        if (rest[i] === '(') depth += 1;
        else if (rest[i] === ')') {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            break;
          }
        }
      }
      rest = rest.slice(i).trimStart();
    }
  }
  if (/^(?:use|type|static)\b/.test(rest)) return true;
  if (/^extern\s+crate\b/.test(rest)) return true;
  if (/^const\b/.test(rest) && !/^const\s+(?:(?:async|unsafe)\s+)*(?:extern\b|fn\b)/.test(rest)) {
    return true;
  }
  return false;
}

function skipRustAttachedItem(code, startIdx) {
  let i = startIdx;
  while (i < code.length && /\s/.test(code[i])) i += 1;
  const semicolonOnly = isSemicolonOnlyRustItemStart(code.slice(i));

  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let startedBrace = false;

  while (i < code.length) {
    const c = code[i];
    if (c === '(') parenDepth += 1;
    else if (c === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (c === '[') bracketDepth += 1;
    else if (c === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (c === '{') {
      if (!semicolonOnly && parenDepth === 0 && bracketDepth === 0) {
        startedBrace = true;
      }
      braceDepth += 1;
    } else if (c === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (
        !semicolonOnly &&
        startedBrace &&
        braceDepth === 0 &&
        parenDepth === 0 &&
        bracketDepth === 0
      ) {
        return i + 1;
      }
    } else if (c === ';' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (semicolonOnly || !startedBrace) {
        return i + 1;
      }
    }
    i += 1;
  }
  return i;
}

function stripRustTestItems(code) {
  let out = '';
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let currentItemStart = 0;
  const blockStack = [];

  while (i < code.length) {
    const ch = code[i];
    if (ch === '(') {
      parenDepth += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '{') {
      if (parenDepth === 0 && bracketDepth === 0) {
        blockStack.push({ itemStart: currentItemStart });
        out += ch;
        currentItemStart = out.length;
      } else {
        out += ch;
      }
      i += 1;
      continue;
    }
    if (ch === '}') {
      out += ch;
      if (parenDepth === 0 && bracketDepth === 0) {
        if (blockStack.length > 0) blockStack.pop();
        currentItemStart = out.length;
      }
      i += 1;
      continue;
    }
    if (ch === ';' && parenDepth === 0 && bracketDepth === 0) {
      out += ch;
      currentItemStart = out.length;
      i += 1;
      continue;
    }

    if (ch === '#' && parenDepth === 0 && bracketDepth === 0) {
      let j = i + 1;
      while (j < code.length && /\s/.test(code[j])) j += 1;

      // Inner attribute: #![...]
      if (code[j] === '!') {
        let k = j + 1;
        while (k < code.length && /\s/.test(code[k])) k += 1;
        if (code[k] === '[') {
          const closeBracket = readBalancedBracket(code, k);
          if (closeBracket !== -1) {
            const inner = code.slice(k + 1, closeBracket);
            if (isTestOnlyRustAttribute(inner)) {
              if (blockStack.length === 0) {
                return '';
              }
              // Strip the entire enclosing item/module header and body up to and including its closing '}'
              const enclosing = blockStack.pop();
              out = `${out.slice(0, enclosing.itemStart)} `;
              currentItemStart = out.length;
              let innerDepth = 0;
              let skipIdx = closeBracket + 1;
              while (skipIdx < code.length) {
                if (code[skipIdx] === '{') innerDepth += 1;
                else if (code[skipIdx] === '}') {
                  if (innerDepth === 0) {
                    skipIdx += 1;
                    break;
                  }
                  innerDepth -= 1;
                }
                skipIdx += 1;
              }
              i = skipIdx;
              continue;
            }
            out += code.slice(i, closeBracket + 1);
            i = closeBracket + 1;
            continue;
          }
        }
      }

      // Outer attribute(s): one or more consecutive #[...] attached to the same item
      if (code[j] === '[') {
        const groupStart = i;
        let scan = i;
        let hasTestOnlyAttr = false;
        let parsedAny = false;

        while (scan < code.length) {
          let wsEnd = scan;
          while (wsEnd < code.length && /\s/.test(code[wsEnd])) wsEnd += 1;
          if (code[wsEnd] !== '#') break;
          let bracketPos = wsEnd + 1;
          while (bracketPos < code.length && /\s/.test(code[bracketPos])) bracketPos += 1;
          if (code[bracketPos] !== '[') break;
          const closeBracket = readBalancedBracket(code, bracketPos);
          if (closeBracket === -1) break;
          parsedAny = true;
          const inner = code.slice(bracketPos + 1, closeBracket);
          if (isTestOnlyRustAttribute(inner)) {
            hasTestOnlyAttr = true;
          }
          scan = closeBracket + 1;
        }

        if (parsedAny) {
          if (hasTestOnlyAttr) {
            out += ' ';
            currentItemStart = out.length;
            i = skipRustAttachedItem(code, scan);
            continue;
          }
          out += code.slice(groupStart, scan);
          i = scan;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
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
    const prodContent = stripRustTestItems(stripRustCommentsAndLiterals(content));
    const fnItemRe =
      /\bpub(?:\s*\([^)]*\))?\s+(?:(?:const|async|unsafe)\s+)*(?:extern(?:\s+"[^"]*")?\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/g;
    let m;
    while ((m = fnItemRe.exec(prodContent)) !== null) {
      symbols.add(m[1]);
    }
    const otherItemRe =
      /\bpub(?:\s*\([^)]*\))?\s+(?:unsafe\s+)?(?:struct|enum|trait|type|static|mod|const(?!\s+(?:async|unsafe|extern|fn)\b))\s+([A-Za-z_][A-Za-z0-9_]*)/g;
    while ((m = otherItemRe.exec(prodContent)) !== null) {
      symbols.add(m[1]);
    }
    const useRe = /\bpub\s+use\s+[^;]*?\b([A-Za-z_][A-Za-z0-9_]*)\s*;/g;
    while ((m = useRe.exec(prodContent)) !== null) {
      symbols.add(m[1]);
    }
    return symbols;
  }

  const scriptKind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.jsx'
        ? ts.ScriptKind.JSX
        : ext === '.ts' || ext === '.mts' || ext === '.cts'
          ? ts.ScriptKind.TS
          : ts.ScriptKind.JS;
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
      if (hasDefaultModifier(stmt)) {
        symbols.add('default');
      } else if (stmt.name) {
        symbols.add(stmt.name.text);
      }
    } else if (
      ts.isModuleDeclaration(stmt) &&
      hasExportModifier(stmt) &&
      ts.isIdentifier(stmt.name)
    ) {
      symbols.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        extractTsBindingNames(decl.name, symbols);
      }
    } else if (ts.isExportAssignment(stmt)) {
      if (!stmt.isExportEquals) {
        symbols.add('default');
      }
    } else if (ts.isExportDeclaration(stmt)) {
      const moduleSpec =
        stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
          ? stmt.moduleSpecifier.text
          : null;

      if (!stmt.exportClause && moduleSpec && moduleSpec.startsWith('.')) {
        const targetFile = resolveTsModulePath(dir, moduleSpec);
        if (targetFile) {
          for (const sym of collectExportedSymbolsFromCode(targetFile, visited)) {
            if (sym !== 'default') {
              symbols.add(sym);
            }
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
      const lineCount = fs
        .readFileSync(path.join(repoRoot, rel), 'utf8')
        .replace(/\r\n/g, '\n')
        .trimEnd()
        .split('\n').length;
      if (lineCount > ROOT_AGENTS_MAX_LINES) {
        violations.push({
          rule: 'agents-md-line-budget',
          path: rel,
          message: `Root AGENTS.md is ${lineCount} lines (hard limit <= ${ROOT_AGENTS_MAX_LINES})`,
          fix: `Keep root AGENTS.md as a <=${ROOT_AGENTS_MAX_LINES}-line navigation map and move detailed guides into ARCHITECTURE.md or docs/.`,
        });
      }
    } else if (rel === 'LESSONS.md') {
      const lineCount = fs
        .readFileSync(path.join(repoRoot, rel), 'utf8')
        .replace(/\r\n/g, '\n')
        .trimEnd()
        .split('\n').length;
      if (lineCount > LESSONS_MD_MAX_LINES) {
        violations.push({
          rule: 'lessons-md-line-budget',
          path: rel,
          message: `Root LESSONS.md is ${lineCount} lines (hard limit <= ${LESSONS_MD_MAX_LINES})`,
          fix: `Graduate repeated pitfalls (Seen 3x across distinct calendar days) into deterministic AST/static checks under tooling/checks/ and prune LESSONS.md to <= ${LESSONS_MD_MAX_LINES} lines.`,
        });
      }
    } else if (rel.startsWith('packages/') && path.basename(rel) === 'AGENTS.md') {
      const lineCount = fs
        .readFileSync(path.join(repoRoot, rel), 'utf8')
        .replace(/\r\n/g, '\n')
        .trimEnd()
        .split('\n').length;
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

    // Also support standalone single-line <!-- @symbols: relative/path.ts#SymA,SymB --> directives
    // (outside fenced code blocks, indented code blocks, and CommonMark inline code spans)
    for (const directive of extractSymbolDirectives(content)) {
      if (!directive.valid) {
        violations.push({
          rule: 'invalid-symbol-directive',
          path: rel,
          message: `Malformed or non-standalone @symbols directive "<!-- @symbols: ${directive.raw} -->" at line ${directive.line} (must be a single standalone line with <=3 leading spaces formatted as "<!-- @symbols: <relative-path>#<ExportedSymbol>[,<ExportedSymbol2>] -->")`,
          fix: `Place the directive on its own standalone line in ${rel} as "<!-- @symbols: <relative-path>#<ExportedSymbol>[,<ExportedSymbol2>] -->".`,
        });
        continue;
      }
      const { targetSpec, syms } = directive;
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

    const adrDoc = parseAdrDocument(content);
    const parsedStatus = adrDoc.statusRaw ? parseAdrStatus(adrDoc.statusRaw) : null;

    if (!adrDoc.title) {
      violations.push({
        rule: 'adr-missing-title',
        path: rel,
        message: `ADR "${rel}" is missing a top-level "# Title" heading`,
        fix: `Add a clear "# <Decision Title>" heading at line 1 of ${rel}.`,
      });
    }

    if (!adrDoc.statusRaw) {
      violations.push({
        rule: 'adr-missing-metadata',
        path: rel,
        message: `ADR "${rel}" is missing "- **Status**: <Accepted | Proposed | Superseded by ...>"`,
        fix: `Add standard MADR "- **Status**: Accepted" and "- **Date**: YYYY-MM-DD" metadata lines under the title in ${rel}.`,
      });
    } else if (!parsedStatus) {
      violations.push({
        rule: 'adr-invalid-status',
        path: rel,
        message: `ADR "${rel}" has non-standard Status "${adrDoc.statusRaw}"`,
        fix: `Use one of: "Accepted", "Proposed", "Deprecated", or "Superseded by [ADR NNNN](./NNNN-...)".`,
      });
    } else {
      if (
        parsedStatus.kind === 'superseded' &&
        !/\[ADR\s+\d{4}\]\(\.\/\d{4}-[^)]+\.md\)/.test(parsedStatus.raw)
      ) {
        violations.push({
          rule: 'adr-superseded-missing-link',
          path: rel,
          message: `Superseded ADR "${rel}" Status must link to superseding ADR(s)`,
          fix: `Format Status in ${rel} as: "- **Status**: Superseded by [ADR NNNN](./NNNN-slug.md)".`,
        });
      }
      if (parsedStatus.kind === 'accepted' && (liveProdSymbolsByFile.get(rel) ?? 0) < 1) {
        violations.push({
          rule: 'adr-missing-live-symbols',
          path: rel,
          message: `Accepted ADR "${rel}" must assert at least one live production exported symbol via <!-- @symbols: ... -->`,
          fix: `Add "<!-- @symbols: ../../packages/<pkg>/src/<module>.ts#<ExportedSymbol> -->" right below "- **Date**: ..." in ${rel} (or mark the ADR "Superseded by [ADR NNNN](./NNNN-...)" if its code was retired).`,
        });
      }
    }

    if (!adrDoc.dateRaw) {
      violations.push({
        rule: 'adr-missing-metadata',
        path: rel,
        message: `ADR "${rel}" is missing "- **Date**: YYYY-MM-DD"`,
        fix: `Add "- **Date**: YYYY-MM-DD" right below "- **Status**: ..." in ${rel}.`,
      });
    }

    if (lockedBodies) {
      const actualHash = crypto.createHash('sha256').update(adrDoc.body, 'utf8').digest('hex');
      const expectedHash = lockedBodies[rel];
      if (expectedHash && actualHash !== expectedHash) {
        violations.push({
          rule: 'adr-accepted-body-tampered',
          path: rel,
          message: `Decision body of locked ADR "${rel}" was modified after acceptance`,
          fix: `Revert body edits to ${rel}; Accepted ADRs are append-only historical records. To change a decision, add a new ADR file and update only "- **Status**: Superseded by [ADR NNNN](./NNNN-...)".`,
        });
      } else if (
        !expectedHash &&
        (parsedStatus?.kind === 'accepted' || parsedStatus?.kind === 'superseded')
      ) {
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

  // 6. Module README.md boundary cards (<= 60 lines, required sections, live production @symbols)
  for (const rel of mdFiles) {
    if (!rel.startsWith('packages/') || path.basename(rel) !== 'README.md') continue;
    const raw = fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');
    const lineCount = raw.trimEnd().split('\n').length;
    if (lineCount > MODULE_README_MAX_LINES) {
      violations.push({
        rule: 'module-readme-line-budget',
        path: rel,
        message: `Module boundary card ${rel} is ${lineCount} lines (hard limit <= ${MODULE_README_MAX_LINES})`,
        fix: `Trim ${rel} to <= ${MODULE_README_MAX_LINES} lines keeping only 职责 / 非职责 / 核心不变量 and @symbols.`,
      });
    }
    const missingSections = MODULE_README_REQUIRED_SECTIONS.filter(
      (sec) => !new RegExp(`^##\\s+.*${sec}`, 'm').test(raw),
    );
    if (missingSections.length > 0) {
      violations.push({
        rule: 'module-readme-missing-sections',
        path: rel,
        message: `Module boundary card ${rel} is missing required section(s): ${missingSections.join(', ')}`,
        fix: `Add "## 职责", "## 非职责", and "## 核心不变量" sections to ${rel}.`,
      });
    }
    if (rel !== 'packages/test-kit/README.md' && (liveProdSymbolsByFile.get(rel) ?? 0) < 1) {
      violations.push({
        rule: 'module-readme-missing-live-symbols',
        path: rel,
        message: `Production module boundary card ${rel} must assert at least one live production exported symbol via <!-- @symbols: ... -->`,
        fix: `Add a standalone "<!-- @symbols: ./path/to/module.ts#ExportedSymbol -->" directive to ${rel}.`,
      });
    }
  }

  // 7. ARCHITECTURE.md <-> .depcruise.cjs automated layer consistency check
  const archPath = path.join(repoRoot, 'ARCHITECTURE.md');
  const depcruisePath = path.join(repoRoot, '.depcruise.cjs');
  if (fs.existsSync(archPath) && fs.existsSync(depcruisePath)) {
    const archText = fs.readFileSync(archPath, 'utf8');
    const depPatterns = collectDepcruiseRulePatterns(depcruisePath);
    const hasLayerInDepcruise = (name) => new RegExp(`\\b${name}\\b`).test(depPatterns);

    for (const dir of listSubdirs(path.join(repoRoot, 'packages/daemon/src'))) {
      if (!archText.includes(`\`${dir}/\``)) {
        violations.push({
          rule: 'architecture-depcruise-drift',
          path: 'ARCHITECTURE.md',
          message: `Daemon directory "packages/daemon/src/${dir}/" is not documented in ARCHITECTURE.md`,
          fix: `Document "\`${dir}/\`" in ARCHITECTURE.md §2 so top-level docs stay synchronized with the codebase.`,
        });
      }
      if (!hasLayerInDepcruise(dir)) {
        violations.push({
          rule: 'architecture-depcruise-drift',
          path: '.depcruise.cjs',
          message: `Daemon directory "packages/daemon/src/${dir}/" is not referenced in any .depcruise.cjs rule`,
          fix: `Add explicit dependency rules covering "${dir}" in .depcruise.cjs.`,
        });
      }
    }

    for (const sub of listSubdirs(path.join(repoRoot, 'packages/daemon/src/adapters'))) {
      if (!archText.includes(`\`${sub}/\``)) {
        violations.push({
          rule: 'architecture-depcruise-drift',
          path: 'ARCHITECTURE.md',
          message: `Daemon adapter directory "packages/daemon/src/adapters/${sub}/" is not documented in ARCHITECTURE.md`,
          fix: `List "\`${sub}/\`" under adapters/ in ARCHITECTURE.md §2.`,
        });
      }
    }

    for (const layer of listSubdirs(path.join(repoRoot, 'packages/web/src/client'))) {
      if (!archText.includes(`\`${layer}/\``)) {
        violations.push({
          rule: 'architecture-depcruise-drift',
          path: 'ARCHITECTURE.md',
          message: `Web client layer "packages/web/src/client/${layer}/" is not documented in ARCHITECTURE.md`,
          fix: `Document "\`${layer}/\`" in ARCHITECTURE.md §3.`,
        });
      }
      if (!hasLayerInDepcruise(layer)) {
        violations.push({
          rule: 'architecture-depcruise-drift',
          path: '.depcruise.cjs',
          message: `Web client layer "packages/web/src/client/${layer}/" is not referenced in any .depcruise.cjs rule`,
          fix: `Add explicit dependency rules covering "${layer}" in .depcruise.cjs.`,
        });
      }
    }

    for (const slice of listSubdirs(path.join(repoRoot, 'packages/web/src/client/features'))) {
      if (!archText.includes(`\`${slice}\``)) {
        violations.push({
          rule: 'architecture-depcruise-drift',
          path: 'ARCHITECTURE.md',
          message: `Web feature slice "packages/web/src/client/features/${slice}" is not documented in ARCHITECTURE.md`,
          fix: `Add "\`${slice}\`" to the feature slice list in ARCHITECTURE.md §3.`,
        });
      }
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
