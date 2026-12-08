import { createElement, type ReactNode } from 'react';

export type SyntaxTokenKind = 'plain' | 'kw' | 'str' | 'cmt' | 'num' | 'type' | 'fn' | 'attr';

export interface SyntaxToken {
  readonly kind: SyntaxTokenKind;
  readonly text: string;
}

const MAX_HIGHLIGHT_LINE_LENGTH = 1_000;
export const MAX_HIGHLIGHT_TOTAL_LINES = 5_000;

type LanguageFamily =
  | 'ts'
  | 'rust'
  | 'python'
  | 'json'
  | 'shell'
  | 'css'
  | 'html'
  | 'sql'
  | 'yaml'
  | 'markdown'
  | 'plain';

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
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
    case 'typescript':
    case 'javascript':
    case 'go':
    case 'java':
    case 'c':
    case 'cpp':
    case 'cc':
    case 'h':
    case 'hpp':
      return 'ts';
    case 'rs':
    case 'rust':
      return 'rust';
    case 'py':
    case 'python':
      return 'python';
    case 'json':
    case 'jsonc':
      return 'json';
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'shell':
    case 'ps1':
    case 'powershell':
      return 'shell';
    case 'css':
    case 'scss':
    case 'less':
      return 'css';
    case 'html':
    case 'htm':
    case 'xml':
    case 'svg':
      return 'html';
    case 'sql':
      return 'sql';
    case 'yml':
    case 'yaml':
    case 'toml':
    case 'ini':
      return 'yaml';
    case 'md':
    case 'mdx':
    case 'markdown':
      return 'markdown';
    default:
      return 'plain';
  }
}

const KEYWORDS_BY_LANG: Readonly<Record<LanguageFamily, ReadonlySet<string>>> = {
  ts: new Set([
    'import', 'export', 'from', 'default', 'as', 'type', 'interface', 'class', 'extends', 'implements',
    'const', 'let', 'var', 'function', 'async', 'await', 'return', 'if', 'else', 'switch', 'case',
    'break', 'continue', 'for', 'of', 'in', 'while', 'do', 'try', 'catch', 'finally', 'throw',
    'new', 'typeof', 'keyof', 'readonly', 'public', 'private', 'protected', 'static', 'enum',
    'true', 'false', 'null', 'undefined', 'void', 'never', 'unknown', 'any', 'super', 'this',
  ]),
  rust: new Set([
    'use', 'mod', 'pub', 'fn', 'let', 'mut', 'const', 'static', 'struct', 'enum', 'trait', 'impl',
    'for', 'in', 'while', 'loop', 'if', 'else', 'match', 'return', 'break', 'continue', 'async',
    'await', 'move', 'ref', 'where', 'type', 'crate', 'self', 'Self', 'super', 'true', 'false',
    'as', 'unsafe', 'extern', 'Some', 'None', 'Ok', 'Err',
  ]),
  python: new Set([
    'import', 'from', 'as', 'def', 'class', 'return', 'yield', 'if', 'elif', 'else', 'for', 'in',
    'while', 'break', 'continue', 'try', 'except', 'finally', 'raise', 'with', 'pass', 'lambda',
    'and', 'or', 'not', 'is', 'None', 'True', 'False', 'async', 'await', 'global', 'nonlocal',
  ]),
  json: new Set(['true', 'false', 'null']),
  shell: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac',
    'function', 'export', 'local', 'readonly', 'return', 'exit', 'echo', 'set', 'unset',
    'try', 'catch', 'finally', 'param', 'foreach', 'true', 'false',
  ]),
  css: new Set([
    '@media', '@supports', '@import', '@keyframes', '@container', '@property', '@layer',
    'important', 'none', 'auto', 'inherit', 'initial', 'unset', 'flex', 'grid', 'block', 'inline',
  ]),
  html: new Set([]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE',
    'TABLE', 'INDEX', 'ALTER', 'DROP', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AS',
    'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN',
    'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'UNIQUE', 'DEFAULT', 'BEGIN', 'COMMIT', 'ROLLBACK',
    'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create',
    'table', 'index', 'alter', 'drop', 'join', 'left', 'right', 'inner', 'outer', 'on', 'as',
    'order', 'by', 'group', 'having', 'limit', 'offset', 'and', 'or', 'not', 'null', 'is', 'in',
  ]),
  yaml: new Set(['true', 'false', 'null', 'yes', 'no']),
  markdown: new Set([]),
  plain: new Set([]),
};

const BUILTIN_TYPES = new Set([
  'string', 'number', 'boolean', 'object', 'symbol', 'bigint', 'Array', 'Record', 'Map', 'Set',
  'Promise', 'Partial', 'Pick', 'Omit', 'Readonly', 'ReadonlySet', 'ReadonlyMap', 'Buffer',
  'String', 'Vec', 'Option', 'Result', 'Box', 'Path', 'PathBuf', 'u8', 'u16', 'u32', 'u64',
  'i8', 'i16', 'i32', 'i64', 'usize', 'isize', 'bool', 'str', 'int', 'float', 'dict', 'list',
]);

function tokenizeLineInternal(line: string, lang: LanguageFamily): SyntaxToken[] {
  if (line.length === 0 || lang === 'plain' || line.length > MAX_HIGHLIGHT_LINE_LENGTH) {
    return [{ kind: 'plain', text: line }];
  }

  if (lang === 'markdown') {
    if (/^\s*#{1,6}\s/.test(line)) {
      return [{ kind: 'kw', text: line }];
    }
    if (/^\s*>/.test(line)) {
      return [{ kind: 'cmt', text: line }];
    }
    if (/^\s*```/.test(line)) {
      return [{ kind: 'attr', text: line }];
    }
  }

  if (lang === 'yaml') {
    const commentIdx = line.indexOf('#');
    const main = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
    const comment = commentIdx >= 0 ? line.slice(commentIdx) : '';
    const kv = /^(\s*)([\w.-]+)(\s*[:=]\s*)(.*)$/.exec(main);
    if (kv !== null) {
      const tokens: SyntaxToken[] = [];
      if (kv[1]) tokens.push({ kind: 'plain', text: kv[1] });
      tokens.push({ kind: 'attr', text: kv[2]! });
      tokens.push({ kind: 'plain', text: kv[3]! });
      if (kv[4]) {
        const val = kv[4];
        if (/^['"]/.test(val)) {
          tokens.push({ kind: 'str', text: val });
        } else if (/^-?\d+(?:\.\d+)?$/.test(val.trim())) {
          tokens.push({ kind: 'num', text: val });
        } else if (KEYWORDS_BY_LANG.yaml.has(val.trim().toLowerCase())) {
          tokens.push({ kind: 'kw', text: val });
        } else {
          tokens.push({ kind: 'plain', text: val });
        }
      }
      if (comment) tokens.push({ kind: 'cmt', text: comment });
      return tokens;
    }
  }

  const kwSet = KEYWORDS_BY_LANG[lang];
  const commentPrefix =
    lang === 'python' || lang === 'shell' || lang === 'yaml'
      ? '#'
      : lang === 'sql'
        ? '--'
        : '//';

  const regex =
    lang === 'html'
      ? /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][A-Za-z0-9:-]*)|(\s[A-Za-z_:][A-Za-z0-9_.:-]*(?==))|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g
      : /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\/.*$|#.*$|--.*$|\/\*.*?\*\/)|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$@][A-Za-z0-9_$-]*\b)/g;

  const tokens: SyntaxToken[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    const full = match[0];

    // Guard against matching `#` or `--` as comments in C-style languages
    if (lang !== 'html' && match[2] !== undefined) {
      const isValidComment =
        full.startsWith('/*') ||
        (commentPrefix === '//' && full.startsWith('//')) ||
        (commentPrefix === '#' && full.startsWith('#')) ||
        (commentPrefix === '--' && full.startsWith('--'));
      if (!isValidComment) {
        regex.lastIndex = match.index + 1;
        continue;
      }
    }

    if (match.index > lastIndex) {
      tokens.push({ kind: 'plain', text: line.slice(lastIndex, match.index) });
    }

    if (lang === 'html') {
      if (match[1] !== undefined) {
        tokens.push({ kind: 'cmt', text: full });
      } else if (match[2] !== undefined) {
        tokens.push({ kind: 'kw', text: full });
      } else if (match[3] !== undefined) {
        tokens.push({ kind: 'attr', text: full });
      } else if (match[4] !== undefined) {
        tokens.push({ kind: 'str', text: full });
      }
    } else if (match[1] !== undefined) {
      if (lang === 'json' && line.slice(match.index + full.length).trimStart().startsWith(':')) {
        tokens.push({ kind: 'attr', text: full });
      } else {
        tokens.push({ kind: 'str', text: full });
      }
    } else if (match[2] !== undefined) {
      tokens.push({ kind: 'cmt', text: full });
    } else if (match[3] !== undefined) {
      tokens.push({ kind: 'num', text: full });
    } else if (match[4] !== undefined) {
      const word = full;
      const nextChar = line[match.index + word.length];
      if (kwSet.has(word)) {
        tokens.push({ kind: 'kw', text: word });
      } else if (BUILTIN_TYPES.has(word) || (/^[A-Z][A-Za-z0-9_]+$/.test(word) && lang !== 'sql')) {
        tokens.push({ kind: 'type', text: word });
      } else if (nextChar === '(') {
        tokens.push({ kind: 'fn', text: word });
      } else {
        tokens.push({ kind: 'plain', text: word });
      }
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < line.length) {
    tokens.push({ kind: 'plain', text: line.slice(lastIndex) });
  }

  return tokens.length > 0 ? tokens : [{ kind: 'plain', text: line }];
}

export function tokenizeCodeLine(line: string, langOrPath: string): readonly SyntaxToken[] {
  const lang = detectLanguageFromPathOrHint(langOrPath);
  return tokenizeLineInternal(line, lang);
}

export function renderHighlightedLine(
  line: string,
  langOrPath: string,
  keyPrefix: string,
): ReactNode {
  const tokens = tokenizeCodeLine(line, langOrPath);
  if (tokens.length === 1 && tokens[0]?.kind === 'plain') {
    return line;
  }
  return tokens.map((tok, idx) =>
    tok.kind === 'plain'
      ? tok.text
      : createElement('span', { key: `${keyPrefix}-${idx}`, className: `tok-${tok.kind}` }, tok.text),
  );
}
