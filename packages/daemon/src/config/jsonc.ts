import fs from 'node:fs';

/**
 * String-literal-aware zero-dependency JSONC stripper for `opencode.jsonc`:
 * removes `//` line comments, `/* ... *\/` block comments, and trailing commas before `}` / `]`
 * while preserving URLs and comment-like tokens inside JSON string literals.
 */
export function stripJsoncCommentsAndTrailingCommas(input: string): string {
  const out: string[] = [];
  const len = input.length;
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < len) {
    const ch = input[i]!;

    if (inString) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out.push(ch);
      i += 1;
      continue;
    }

    // Line comment //
    if (ch === '/' && i + 1 < len && input[i + 1] === '/') {
      i += 2;
      while (i < len && input[i] !== '\n' && input[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && i + 1 < len && input[i + 1] === '*') {
      i += 2;
      while (i < len) {
        if (input[i] === '*' && i + 1 < len && input[i + 1] === '/') {
          i += 2;
          break;
        }
        if (input[i] === '\n') {
          out.push('\n');
        }
        i += 1;
      }
      continue;
    }

    // Trailing comma before } or ] (skipping whitespace & comments)
    if (ch === ',') {
      let j = i + 1;
      let isTrailing = false;
      while (j < len) {
        const next = input[j]!;
        if (next === ' ' || next === '\t' || next === '\n' || next === '\r') {
          j += 1;
          continue;
        }
        if (next === '/' && j + 1 < len && input[j + 1] === '/') {
          j += 2;
          while (j < len && input[j] !== '\n' && input[j] !== '\r') {
            j += 1;
          }
          continue;
        }
        if (next === '/' && j + 1 < len && input[j + 1] === '*') {
          j += 2;
          while (j < len) {
            if (input[j] === '*' && j + 1 < len && input[j + 1] === '/') {
              j += 2;
              break;
            }
            j += 1;
          }
          continue;
        }
        if (next === '}' || next === ']') {
          isTrailing = true;
        }
        break;
      }
      if (isTrailing) {
        i += 1;
        continue;
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

/**
 * Reads `opencode.jsonc` / `opencode.json` into a plain value, tolerating comments and trailing
 * commas (opencode's own config format). Returns `null` for a missing file, an unreadable file, or
 * non-strict JSON — config parsing is never fatal for a probe.
 */
export function readJsoncFileSafe(filePath: string): unknown {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(stripJsoncCommentsAndTrailingCommas(raw)) as unknown;
  } catch {
    return null;
  }
}
