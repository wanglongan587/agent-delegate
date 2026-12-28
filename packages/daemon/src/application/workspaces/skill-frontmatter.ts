export interface ParsedSkillFrontmatter {
  readonly name: string | null;
  readonly description: string;
}

const FRONTMATTER_REGEX = /^---\n([\s\S]*?)\n---(?:\n|$)/;
const EMPTY_FRONTMATTER_REGEX = /^---\n---(?:\n|$)/;
const TOP_LEVEL_KEY_REGEX = /^([A-Za-z0-9_-]+):(.*)$/;
const BLOCK_SCALAR_HEADER_REGEX = /^([|>])(?:([+-])|([0-9]+[+-]?|[+-][0-9]+))?(?:\s+#.*)?$/;
const MARKDOWN_HR_REGEX = /^[-*_]{3,}$/;

function normalizeLineEndings(markdown: string): string {
  return markdown
    .replace(/^\ufeff/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function stripOptionalInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && (i === 0 || raw[i - 1] !== '\\')) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1] ?? ''))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseDoubleQuotedScalar(raw: string): string {
  let out = '';
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '"') {
      return out;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      i += 1;
      switch (next) {
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case '\\':
          out += '\\';
          break;
        case '"':
          out += '"';
          break;
        default:
          out += next;
          break;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function parseSingleQuotedScalar(raw: string): string {
  let out = '';
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "'") {
      if (raw[i + 1] === "'") {
        out += "'";
        i += 1;
      } else {
        return out;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function foldBlockLines(lines: readonly string[]): string {
  const paragraphs: string[] = [];
  let currentParts: string[] = [];

  for (const line of lines) {
    if (line.trim().length === 0) {
      if (currentParts.length > 0) {
        paragraphs.push(currentParts.join(' '));
        currentParts = [];
      }
    } else {
      currentParts.push(line.trim());
    }
  }
  if (currentParts.length > 0) {
    paragraphs.push(currentParts.join(' '));
  }
  return paragraphs.join('\n');
}

function parseBlockScalar(
  lines: readonly string[],
  startIndex: number,
  style: '|' | '>',
): { readonly value: string; readonly nextIndex: number } {
  const collected: string[] = [];
  let j = startIndex;
  while (j < lines.length) {
    const line = lines[j]!;
    if (line.trim().length === 0 || /^[ \t]+/.test(line)) {
      collected.push(line);
      j += 1;
    } else {
      break;
    }
  }

  let baseIndent = 0;
  for (const line of collected) {
    if (line.trim().length > 0) {
      const indentMatch = /^[ \t]+/.exec(line);
      baseIndent = indentMatch ? indentMatch[0].length : 0;
      break;
    }
  }

  const stripped = collected.map((line) =>
    line.trim().length === 0 ? '' : line.slice(Math.min(baseIndent, line.length)),
  );

  while (stripped.length > 0 && stripped[stripped.length - 1] === '') {
    stripped.pop();
  }

  const value = style === '|' ? stripped.join('\n') : foldBlockLines(stripped);
  return { value: value.trim(), nextIndex: j };
}

function parseFrontmatterFields(frontmatterBody: string): {
  name: string | null;
  description: string | null;
} {
  const lines = frontmatterBody.split('\n');
  let name: string | null = null;
  let description: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim().length === 0 || line.trimStart().startsWith('#')) {
      continue;
    }
    if (/^[ \t]/.test(line)) {
      continue;
    }
    const keyMatch = TOP_LEVEL_KEY_REGEX.exec(line);
    if (!keyMatch) {
      continue;
    }
    const key = keyMatch[1]!;
    const rawRest = (keyMatch[2] ?? '').trim();

    const blockMatch = BLOCK_SCALAR_HEADER_REGEX.exec(rawRest);
    let parsedValue: string;
    if (blockMatch) {
      const style = blockMatch[1] === '>' ? '>' : '|';
      const block = parseBlockScalar(lines, i + 1, style);
      parsedValue = block.value;
      i = block.nextIndex - 1;
    } else if (rawRest.startsWith('"')) {
      parsedValue = parseDoubleQuotedScalar(rawRest).trim();
    } else if (rawRest.startsWith("'")) {
      parsedValue = parseSingleQuotedScalar(rawRest).trim();
    } else {
      parsedValue = stripOptionalInlineComment(rawRest);
    }

    if (key === 'name' && parsedValue.length > 0) {
      name = parsedValue;
    } else if (key === 'description' && parsedValue.length > 0) {
      description = parsedValue;
    }
  }

  return { name, description };
}

function extractFallbackDescription(body: string): string {
  const lines = body.split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || MARKDOWN_HR_REGEX.test(trimmed)) {
      continue;
    }
    const withoutHeading = trimmed.replace(/^#{1,6}\s*/, '').trim();
    if (withoutHeading.length > 0) {
      return withoutHeading;
    }
  }
  return '';
}

function splitFrontmatter(normalized: string): {
  readonly hasFrontmatter: boolean;
  readonly frontmatterBody: string | null;
  readonly markdownBody: string;
} {
  const match = FRONTMATTER_REGEX.exec(normalized);
  if (match) {
    return {
      hasFrontmatter: true,
      frontmatterBody: match[1] ?? '',
      markdownBody: normalized.slice(match[0].length),
    };
  }
  const emptyMatch = EMPTY_FRONTMATTER_REGEX.exec(normalized);
  if (emptyMatch) {
    return {
      hasFrontmatter: true,
      frontmatterBody: '',
      markdownBody: normalized.slice(emptyMatch[0].length),
    };
  }
  return {
    hasFrontmatter: false,
    frontmatterBody: null,
    markdownBody: normalized,
  };
}

function formatYamlScalar(value: string): string {
  if (value.length === 0) {
    return '""';
  }
  const hasUnsafeStart = /^[-?:,\[\]{}#&*!|>'"%@`]/.test(value);
  const hasUnsafeChars = /[\n\r\t\x00-\x1f\x7f"']|:\s|\s#/.test(value);
  const hasEdgeWhitespace = value.trim() !== value;
  if (hasUnsafeStart || hasUnsafeChars || hasEdgeWhitespace) {
    return JSON.stringify(value);
  }
  return value;
}

/**
 * Pure-TypeScript parser for `SKILL.md` YAML frontmatter.
 * Normalizes CRLF line endings, extracts `name` and `description` (supporting quoted,
 * unquoted, literal `|`, and folded `>` scalars), and falls back cleanly when omitted.
 */
export function parseSkillFrontmatter(
  markdown: string,
  fallbackName?: string,
): ParsedSkillFrontmatter {
  const normalized = normalizeLineEndings(markdown);
  const { frontmatterBody, markdownBody } = splitFrontmatter(normalized);

  const parsedFields =
    frontmatterBody !== null
      ? parseFrontmatterFields(frontmatterBody)
      : { name: null, description: null };

  const cleanFallbackName =
    fallbackName !== undefined && fallbackName.trim().length > 0 ? fallbackName.trim() : null;
  const name = parsedFields.name ?? cleanFallbackName;
  const description = parsedFields.description ?? extractFallbackDescription(markdownBody);

  return { name, description };
}

/**
 * Formats `SKILL.md` content: preserves existing valid frontmatter (containing a non-empty `name`),
 * or prepends clean YAML frontmatter (`name` + `description`) when omitted.
 */
export function formatSkillMarkdown(
  name: string,
  description: string,
  bodyOrMarkdown: string,
): string {
  const normalized = normalizeLineEndings(bodyOrMarkdown);
  const split = splitFrontmatter(normalized);
  if (split.hasFrontmatter && split.frontmatterBody !== null) {
    const fields = parseFrontmatterFields(split.frontmatterBody);
    if (fields.name !== null) {
      return normalized;
    }
  }

  const body = split.hasFrontmatter
    ? split.markdownBody.replace(/^\n+/, '')
    : normalized.replace(/^\n+/, '');
  const header = `---\nname: ${formatYamlScalar(name)}\ndescription: ${formatYamlScalar(description)}\n---\n`;
  return body.length > 0 ? `${header}${body}` : header;
}

/**
 * Updates `name` and `description` inside existing YAML frontmatter (preserving other keys and body),
 * or prepends frontmatter if missing.
 */
export function updateSkillFrontmatterMetadata(
  markdown: string,
  name: string,
  description: string,
): string {
  const normalized = normalizeLineEndings(markdown);
  const split = splitFrontmatter(normalized);
  if (!split.hasFrontmatter || split.frontmatterBody === null) {
    return formatSkillMarkdown(name, description, normalized);
  }

  const lines = split.frontmatterBody.split('\n');
  const retainedLines: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!/^[ \t]/.test(line)) {
      const keyMatch = TOP_LEVEL_KEY_REGEX.exec(line);
      if (keyMatch && (keyMatch[1] === 'name' || keyMatch[1] === 'description')) {
        const rawRest = (keyMatch[2] ?? '').trim();
        if (BLOCK_SCALAR_HEADER_REGEX.test(rawRest)) {
          let j = i + 1;
          while (j < lines.length && (lines[j]!.trim().length === 0 || /^[ \t]+/.test(lines[j]!))) {
            j += 1;
          }
          i = j - 1;
        }
        continue;
      }
    }
    retainedLines.push(line);
  }

  const nextFrontmatterLines = [
    `name: ${formatYamlScalar(name)}`,
    `description: ${formatYamlScalar(description)}`,
    ...retainedLines.filter((l, idx) => !(idx === retainedLines.length - 1 && l.trim() === '')),
  ];
  const body = split.markdownBody.replace(/^\n+/, '');
  const header = `---\n${nextFrontmatterLines.join('\n')}\n---\n`;
  return body.length > 0 ? `${header}${body}` : header;
}
