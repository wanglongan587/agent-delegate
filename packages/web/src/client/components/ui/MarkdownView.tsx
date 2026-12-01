import { Fragment, type ReactElement, type ReactNode } from 'react';

export interface MarkdownViewProps {
  readonly content: string;
  readonly className?: string;
}

const ALLOWED_LINK_PROTOCOLS = ['http:', 'https:', 'mailto:'];

export function isSafeMarkdownHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    trimmed.startsWith('\\')
  ) {
    return false;
  }
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return true;
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) {
    return !/[\x00-\x20]/.test(trimmed);
  }
  const scheme = trimmed.slice(0, colonIdx + 1).toLowerCase();
  return ALLOWED_LINK_PROTOCOLS.includes(scheme);
}

function renderInlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRegex =
    /(`[^`]+`)|(\*\*[^*\n]+?\*\*)|((?<![A-Za-z0-9_])__[^\s_](?:(?:[^\n_]|(?<=[A-Za-z0-9_])_(?=[A-Za-z0-9_]))*?[^\s_])?__(?![A-Za-z0-9_]))|(\[[^\]\n]+\]\([^)\n]+\))|(\*[^*\n]+?\*)|((?<![A-Za-z0-9_])_[^\s_](?:(?:[^\n_]|(?<=[A-Za-z0-9_])_(?=[A-Za-z0-9_]))*?[^\s_])?_(?![A-Za-z0-9_]))/g;

  let lastIndex = 0;
  let tokenIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const full = match[0];
    const key = `${keyPrefix}-${tokenIndex++}`;

    if (match[1] !== undefined) {
      nodes.push(
        <code
          key={key}
          style={{
            background: 'var(--bg-code)',
            padding: '1px 5px',
            borderRadius: 'var(--radius-sm)',
            fontSize: 12,
          }}
        >
          {full.slice(1, -1)}
        </code>,
      );
    } else if (match[2] !== undefined || match[3] !== undefined) {
      nodes.push(<strong key={key}>{renderInlineMarkdown(full.slice(2, -2), key)}</strong>);
    } else if (match[4] !== undefined) {
      const sep = full.indexOf('](');
      const label = full.slice(1, sep);
      const rawHref = full.slice(sep + 2, -1);
      if (isSafeMarkdownHref(rawHref)) {
        nodes.push(
          <a
            key={key}
            href={rawHref.trim()}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: 'var(--accent-primary)', textDecoration: 'underline' }}
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(<span key={key}>{label}</span>);
      }
    } else if (match[5] !== undefined || match[6] !== undefined) {
      nodes.push(<em key={key}>{renderInlineMarkdown(full.slice(1, -1), key)}</em>);
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

type MarkdownBlock =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly text: string }
  | { readonly kind: 'code'; readonly language: string; readonly code: string }
  | { readonly kind: 'blockquote'; readonly lines: readonly string[] }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly string[] }
  | { readonly kind: 'hr' }
  | { readonly kind: 'paragraph'; readonly text: string };

function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const language = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      blocks.push({ kind: 'code', language, code: codeLines.join('\n') });
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (headingMatch !== null) {
      const level = Math.min(6, Math.max(1, (headingMatch[1] ?? '#').length)) as
        | 1
        | 2
        | 3
        | 4
        | 5
        | 6;
      blocks.push({ kind: 'heading', level, text: headingMatch[2] ?? '' });
      i += 1;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ kind: 'blockquote', lines: quoteLines });
      continue;
    }

    const unorderedMatch = /^[-*+]\s+(.*)$/.exec(trimmed);
    if (unorderedMatch !== null) {
      const items: string[] = [];
      while (i < lines.length) {
        const current = (lines[i] ?? '').trim();
        const m = /^[-*+]\s+(.*)$/.exec(current);
        if (m === null) {
          break;
        }
        items.push(m[1] ?? '');
        i += 1;
      }
      blocks.push({ kind: 'list', ordered: false, items });
      continue;
    }

    const orderedMatch = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (orderedMatch !== null) {
      const items: string[] = [];
      while (i < lines.length) {
        const current = (lines[i] ?? '').trim();
        const m = /^\d+\.\s+(.*)$/.exec(current);
        if (m === null) {
          break;
        }
        items.push(m[1] ?? '');
        i += 1;
      }
      blocks.push({ kind: 'list', ordered: true, items });
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? '';
      const curTrimmed = current.trim();
      if (
        curTrimmed.length === 0 ||
        curTrimmed.startsWith('```') ||
        curTrimmed.startsWith('>') ||
        /^(#{1,6})\s+/.test(curTrimmed) ||
        /^[-*+]\s+/.test(curTrimmed) ||
        /^\d+\.\s+/.test(curTrimmed) ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(curTrimmed)
      ) {
        break;
      }
      paraLines.push(current);
      i += 1;
    }
    blocks.push({ kind: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

function renderHeading(
  level: 1 | 2 | 3 | 4 | 5 | 6,
  children: ReactNode,
  key: string,
): ReactElement {
  const fontSizeByLevel: Record<1 | 2 | 3 | 4 | 5 | 6, number> = {
    1: 18,
    2: 16,
    3: 14,
    4: 13,
    5: 12,
    6: 12,
  };
  const style = {
    margin: '4px 0 2px',
    fontSize: fontSizeByLevel[level],
    fontWeight: 600,
  };
  switch (level) {
    case 1:
      return <h1 key={key} style={style}>{children}</h1>;
    case 2:
      return <h2 key={key} style={style}>{children}</h2>;
    case 3:
      return <h3 key={key} style={style}>{children}</h3>;
    case 4:
      return <h4 key={key} style={style}>{children}</h4>;
    case 5:
      return <h5 key={key} style={style}>{children}</h5>;
    case 6:
      return <h6 key={key} style={style}>{children}</h6>;
  }
}

export function MarkdownView({ content, className }: MarkdownViewProps): ReactElement {
  const blocks = parseMarkdownBlocks(content);
  const classes = className ? `markdown-view ${className}` : 'markdown-view';

  return (
    <div
      className={classes}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        wordBreak: 'break-word',
      }}
    >
      {blocks.map((block, index) => {
        const key = `md-${index}`;
        switch (block.kind) {
          case 'heading':
            return renderHeading(block.level, renderInlineMarkdown(block.text, key), key);
          case 'code':
            return (
              <pre
                key={key}
                data-language={block.language || undefined}
                style={{
                  margin: 0,
                  padding: '8px 10px',
                  background: 'var(--bg-code)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-md)',
                  overflowX: 'auto',
                  fontSize: 12,
                }}
              >
                <code>{block.code}</code>
              </pre>
            );
          case 'blockquote':
            return (
              <blockquote
                key={key}
                style={{
                  margin: 0,
                  padding: '4px 10px',
                  borderLeft: '3px solid var(--accent-primary)',
                  background: 'var(--bg-elevated)',
                  color: 'var(--text-secondary)',
                }}
              >
                {block.lines.map((line, lineIdx) => (
                  <Fragment key={`${key}-q-${lineIdx}`}>
                    {lineIdx > 0 ? <br /> : null}
                    {renderInlineMarkdown(line, `${key}-q-${lineIdx}`)}
                  </Fragment>
                ))}
              </blockquote>
            );
          case 'list': {
            const ListTag = block.ordered ? 'ol' : 'ul';
            return (
              <ListTag key={key} style={{ margin: 0, paddingLeft: 20 }}>
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-li-${itemIdx}`}>
                    {renderInlineMarkdown(item, `${key}-li-${itemIdx}`)}
                  </li>
                ))}
              </ListTag>
            );
          }
          case 'hr':
            return (
              <hr
                key={key}
                style={{
                  border: 'none',
                  borderTop: '1px solid var(--border-subtle)',
                  margin: '4px 0',
                }}
              />
            );
          case 'paragraph': {
            const lines = block.text.split('\n');
            return (
              <p key={key} style={{ margin: 0 }}>
                {lines.map((line, lineIdx) => (
                  <Fragment key={`${key}-p-${lineIdx}`}>
                    {lineIdx > 0 ? <br /> : null}
                    {renderInlineMarkdown(line, `${key}-p-${lineIdx}`)}
                  </Fragment>
                ))}
              </p>
            );
          }
        }
      })}
    </div>
  );
}
