import { common, createLowlight } from 'lowlight';
import powershell from 'highlight.js/lib/languages/powershell';
import { createElement, type ReactNode } from 'react';

type SyntaxTokenKind = 'plain' | 'kw' | 'str' | 'cmt' | 'num' | 'type' | 'fn' | 'attr';

export interface SyntaxToken {
  readonly kind: SyntaxTokenKind;
  readonly text: string;
}

export const MAX_HIGHLIGHT_LINE_LENGTH = 1_000;
export const MAX_HIGHLIGHT_TOTAL_LINES = 5_000;

export type LanguageFamily =
  | 'typescript'
  | 'javascript'
  | 'java'
  | 'c'
  | 'cpp'
  | 'xml'
  | 'css'
  | 'json'
  | 'bash'
  | 'python'
  | 'rust'
  | 'go'
  | 'sql'
  | 'yaml'
  | 'ini'
  | 'markdown'
  | 'diff'
  | 'powershell'
  | 'plain';

const lowlight = createLowlight(common);
lowlight.register({ powershell });

export function detectLanguageFromPathOrHint(hintOrPath: string): LanguageFamily {
  const clean = hintOrPath.trim().toLowerCase();
  if (clean.length === 0) {
    return 'plain';
  }
  const extMatch = /\.([a-z0-9]+)$/.exec(clean);
  const key = extMatch !== null ? extMatch[1]! : clean;

  switch (key) {
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
    case 'typescript':
      return 'typescript';
    case 'java':
      return 'java';
    case 'c':
      return 'c';
    case 'cpp':
    case 'cc':
    case 'cxx':
    case 'h':
    case 'hpp':
    case 'hh':
      return 'cpp';
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
    case 'javascript':
      return 'javascript';
    case 'html':
    case 'htm':
    case 'xml':
    case 'svg':
      return 'xml';
    case 'css':
    case 'scss':
    case 'less':
    case 'sass':
      return 'css';
    case 'json':
    case 'jsonc':
      return 'json';
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'shell':
      return 'bash';
    case 'py':
    case 'python':
      return 'python';
    case 'rs':
    case 'rust':
      return 'rust';
    case 'go':
    case 'golang':
      return 'go';
    case 'sql':
      return 'sql';
    case 'yml':
    case 'yaml':
      return 'yaml';
    case 'ini':
    case 'toml':
    case 'cfg':
    case 'conf':
    case 'properties':
      return 'ini';
    case 'md':
    case 'mdx':
    case 'markdown':
      return 'markdown';
    case 'diff':
    case 'patch':
      return 'diff';
    case 'ps1':
    case 'psm1':
    case 'psd1':
    case 'powershell':
    case 'pwsh':
      return 'powershell';
    default:
      return 'plain';
  }
}

interface HastTextNode {
  readonly type: 'text';
  readonly value: string;
}

interface HastElementNode {
  readonly type: 'element';
  readonly properties?: { readonly className?: readonly (string | number)[] };
  readonly children?: readonly HastNode[];
}

type HastNode =
  | HastTextNode
  | HastElementNode
  | { readonly type: string; readonly value?: string; readonly children?: readonly HastNode[] };

function mapHljsClassToKind(
  classNames: readonly (string | number)[] | undefined,
): SyntaxTokenKind | null {
  if (!classNames || classNames.length === 0) {
    return null;
  }
  const strClasses = classNames.filter((c): c is string => typeof c === 'string');
  for (const cls of strClasses) {
    if (cls === 'hljs-comment' || cls === 'hljs-doctag' || cls === 'hljs-quote') {
      return 'cmt';
    }
    if (
      cls === 'hljs-keyword' ||
      cls === 'hljs-selector-tag' ||
      cls === 'hljs-literal' ||
      cls === 'hljs-meta' ||
      cls === 'hljs-tag' ||
      cls === 'hljs-name'
    ) {
      return 'kw';
    }
    if (
      cls === 'hljs-string' ||
      cls === 'hljs-regexp' ||
      cls === 'hljs-addition' ||
      cls === 'hljs-template-variable'
    ) {
      return 'str';
    }
    if (cls === 'hljs-number') {
      return 'num';
    }
    if (cls === 'hljs-title') {
      if (strClasses.includes('class_')) {
        return 'type';
      }
      return 'fn';
    }
    if (cls === 'hljs-type' || cls === 'hljs-class' || cls === 'hljs-built_in') {
      return 'type';
    }
    if (cls === 'hljs-function') {
      return 'fn';
    }
    if (
      cls === 'hljs-attr' ||
      cls === 'hljs-attribute' ||
      cls === 'hljs-property' ||
      cls === 'hljs-selector-attr' ||
      cls === 'hljs-selector-class' ||
      cls === 'hljs-selector-id' ||
      cls === 'hljs-deletion' ||
      cls === 'hljs-variable' ||
      cls === 'hljs-section' ||
      cls === 'hljs-symbol'
    ) {
      return 'attr';
    }
  }
  return null;
}

function collectHastTokens(
  nodes: readonly HastNode[] | undefined,
  inheritedKind: SyntaxTokenKind,
  out: SyntaxToken[],
): void {
  if (!nodes) {
    return;
  }
  for (const node of nodes) {
    if (node.type === 'text' && typeof node.value === 'string') {
      if (node.value.length > 0) {
        const last = out[out.length - 1];
        if (last && last.kind === inheritedKind) {
          out[out.length - 1] = { kind: inheritedKind, text: last.text + node.value };
        } else {
          out.push({ kind: inheritedKind, text: node.value });
        }
      }
    } else if (node.type === 'element') {
      const el = node as HastElementNode;
      const mapped = mapHljsClassToKind(el.properties?.className);
      collectHastTokens(el.children, mapped ?? inheritedKind, out);
    } else if ('children' in node && Array.isArray(node.children)) {
      collectHastTokens(node.children, inheritedKind, out);
    }
  }
}

function pushBlockToken(lineArr: SyntaxToken[], kind: SyntaxTokenKind, text: string): void {
  if (text.length === 0) return;
  const last = lineArr[lineArr.length - 1];
  if (last && last.kind === kind) {
    lineArr[lineArr.length - 1] = { kind, text: last.text + text };
  } else {
    lineArr.push({ kind, text });
  }
}

function collectHastBlockTokens(
  nodes: readonly HastNode[] | undefined,
  inheritedKind: SyntaxTokenKind,
  linesOut: SyntaxToken[][],
): void {
  if (!nodes) {
    return;
  }
  for (const node of nodes) {
    if (node.type === 'text' && typeof node.value === 'string') {
      const parts = node.value.split('\n');
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]!;
        if (part.length > 0) {
          pushBlockToken(linesOut[linesOut.length - 1]!, inheritedKind, part);
        }
        if (i < parts.length - 1) {
          linesOut.push([]);
        }
      }
    } else if (node.type === 'element') {
      const el = node as HastElementNode;
      const mapped = mapHljsClassToKind(el.properties?.className);
      collectHastBlockTokens(el.children, mapped ?? inheritedKind, linesOut);
    } else if ('children' in node && Array.isArray(node.children)) {
      collectHastBlockTokens(node.children, inheritedKind, linesOut);
    }
  }
}

function tokenizeLineInternal(line: string, lang: LanguageFamily): SyntaxToken[] {
  if (line.length === 0 || lang === 'plain' || line.length > MAX_HIGHLIGHT_LINE_LENGTH) {
    return [{ kind: 'plain', text: line }];
  }

  try {
    const root = lowlight.highlight(lang, line);
    const tokens: SyntaxToken[] = [];
    collectHastTokens(root.children as readonly HastNode[], 'plain', tokens);
    return tokens.length > 0 ? tokens : [{ kind: 'plain', text: line }];
  } catch {
    return [{ kind: 'plain', text: line }];
  }
}

export function tokenizeCodeLine(line: string, langOrPath: string): readonly SyntaxToken[] {
  const lang = detectLanguageFromPathOrHint(langOrPath);
  return tokenizeLineInternal(line, lang);
}

/**
 * Multi-line block tokenizer preserving lexical state (block comments, template literals, etc.)
 * across lines while guaranteeing 1:1 correspondence with each input line.
 */
export function tokenizeCodeBlock(
  lines: readonly string[],
  langOrPath: string,
  options?: { readonly totalLines?: number },
): readonly (readonly SyntaxToken[])[] {
  if (lines.length === 0) {
    return [];
  }
  const lang = detectLanguageFromPathOrHint(langOrPath);
  const effectiveTotal = options?.totalLines ?? lines.length;
  if (lang === 'plain' || effectiveTotal > MAX_HIGHLIGHT_TOTAL_LINES) {
    return lines.map((line) => [{ kind: 'plain', text: line }]);
  }

  const sanitizedLines = lines.map((line) =>
    line.length > MAX_HIGHLIGHT_LINE_LENGTH ? ' ' : line,
  );
  try {
    const root = lowlight.highlight(lang, sanitizedLines.join('\n'));
    const linesOut: SyntaxToken[][] = [[]];
    collectHastBlockTokens(root.children as readonly HastNode[], 'plain', linesOut);
    return lines.map((origLine, idx) => {
      if (origLine.length > MAX_HIGHLIGHT_LINE_LENGTH || origLine.length === 0) {
        return [{ kind: 'plain', text: origLine }];
      }
      const rowTokens = linesOut[idx];
      if (!rowTokens || rowTokens.length === 0) {
        return [{ kind: 'plain', text: origLine }];
      }
      const joined = rowTokens.map((t) => t.text).join('');
      if (joined !== origLine) {
        return [{ kind: 'plain', text: origLine }];
      }
      return rowTokens;
    });
  } catch {
    return lines.map((line) => [{ kind: 'plain', text: line }]);
  }
}

export function renderTokensForLine(
  tokens: readonly SyntaxToken[] | undefined,
  line: string,
  keyPrefix: string,
): ReactNode {
  if (!tokens || (tokens.length === 1 && tokens[0]?.kind === 'plain')) {
    return line;
  }
  return tokens.map((tok, idx) =>
    tok.kind === 'plain'
      ? tok.text
      : createElement(
          'span',
          { key: `${keyPrefix}-${idx}`, className: `tok-${tok.kind}` },
          tok.text,
        ),
  );
}

export function renderHighlightedLine(
  line: string,
  langOrPath: string,
  keyPrefix: string,
): ReactNode {
  const tokens = tokenizeCodeLine(line, langOrPath);
  return renderTokensForLine(tokens, line, keyPrefix);
}
