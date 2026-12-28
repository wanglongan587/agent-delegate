import type { LanguageFamily } from './syntax-highlight.js';

export const KEYWORDS_BY_LANG: Readonly<Record<LanguageFamily, ReadonlySet<string>>> = {
  typescript: new Set([
    'import', 'export', 'from', 'default', 'as', 'type', 'interface', 'class', 'extends', 'implements',
    'const', 'let', 'var', 'function', 'async', 'await', 'return', 'if', 'else', 'switch', 'case',
    'break', 'continue', 'for', 'of', 'in', 'while', 'do', 'try', 'catch', 'finally', 'throw',
    'new', 'typeof', 'keyof', 'readonly', 'public', 'private', 'protected', 'static', 'enum',
    'true', 'false', 'null', 'undefined', 'void', 'never', 'unknown', 'any', 'super', 'this',
  ]),
  javascript: new Set([
    'import', 'export', 'from', 'default', 'as', 'class', 'extends', 'const', 'let', 'var',
    'function', 'async', 'await', 'return', 'if', 'else', 'switch', 'case', 'break', 'continue',
    'for', 'of', 'in', 'while', 'do', 'try', 'catch', 'finally', 'throw', 'new', 'typeof',
    'true', 'false', 'null', 'undefined', 'void', 'super', 'this',
  ]),
  java: new Set([
    'package', 'import', 'public', 'private', 'protected', 'class', 'interface', 'enum', 'extends',
    'implements', 'static', 'final', 'void', 'return', 'if', 'else', 'switch', 'case', 'default',
    'break', 'continue', 'for', 'while', 'do', 'try', 'catch', 'finally', 'throw', 'throws', 'new',
    'this', 'super', 'true', 'false', 'null', 'int', 'long', 'double', 'float', 'boolean', 'char',
  ]),
  c: new Set([
    'include', 'define', 'struct', 'union', 'enum', 'typedef', 'static', 'extern', 'const', 'volatile',
    'void', 'int', 'long', 'short', 'char', 'float', 'double', 'unsigned', 'signed', 'sizeof',
    'return', 'if', 'else', 'switch', 'case', 'default', 'break', 'continue', 'for', 'while', 'do',
    'goto', 'NULL',
  ]),
  cpp: new Set([
    'include', 'define', 'namespace', 'using', 'class', 'struct', 'union', 'enum', 'template', 'typename',
    'public', 'private', 'protected', 'virtual', 'override', 'final', 'static', 'const', 'constexpr',
    'auto', 'void', 'int', 'long', 'bool', 'char', 'float', 'double', 'return', 'if', 'else', 'switch',
    'case', 'default', 'break', 'continue', 'for', 'while', 'do', 'try', 'catch', 'throw', 'new',
    'delete', 'nullptr', 'true', 'false', 'this',
  ]),
  xml: new Set([]),
  css: new Set([
    '@media', '@supports', '@import', '@keyframes', '@container', '@property', '@layer',
    'important', 'none', 'auto', 'inherit', 'initial', 'unset', 'flex', 'grid', 'block', 'inline',
  ]),
  json: new Set(['true', 'false', 'null']),
  bash: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac',
    'function', 'export', 'local', 'readonly', 'return', 'exit', 'echo', 'set', 'unset',
    'true', 'false',
  ]),
  python: new Set([
    'import', 'from', 'as', 'def', 'class', 'return', 'yield', 'if', 'elif', 'else', 'for', 'in',
    'while', 'break', 'continue', 'try', 'except', 'finally', 'raise', 'with', 'pass', 'lambda',
    'and', 'or', 'not', 'is', 'None', 'True', 'False', 'async', 'await', 'global', 'nonlocal',
  ]),
  rust: new Set([
    'use', 'mod', 'pub', 'fn', 'let', 'mut', 'const', 'static', 'struct', 'enum', 'trait', 'impl',
    'for', 'in', 'while', 'loop', 'if', 'else', 'match', 'return', 'break', 'continue', 'async',
    'await', 'move', 'ref', 'where', 'type', 'crate', 'self', 'Self', 'super', 'true', 'false',
    'as', 'unsafe', 'extern', 'Some', 'None', 'Ok', 'Err',
  ]),
  go: new Set([
    'package', 'import', 'func', 'var', 'const', 'type', 'struct', 'interface', 'map', 'chan',
    'go', 'defer', 'return', 'if', 'else', 'switch', 'case', 'default', 'select', 'for', 'range',
    'break', 'continue', 'fallthrough', 'goto', 'true', 'false', 'nil', 'iota',
  ]),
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
  ini: new Set(['true', 'false', 'yes', 'no', 'on', 'off']),
  markdown: new Set([]),
  diff: new Set([]),
  powershell: new Set([
    'if', 'elseif', 'else', 'switch', 'for', 'foreach', 'while', 'do', 'until', 'break',
    'continue', 'return', 'function', 'filter', 'param', 'begin', 'process', 'end', 'try',
    'catch', 'finally', 'throw', 'trap', 'in', 'class', 'enum', 'using', 'true', 'false', 'null',
  ]),
  plain: new Set([]),
};
