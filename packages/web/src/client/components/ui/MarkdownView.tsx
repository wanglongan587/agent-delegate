import {
  Fragment,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useState,
} from 'react';
import {
  getCachedBlobObjectUrl,
  putCachedBlobObjectUrl,
} from '../../lib/api-client.js';
import {
  isClickableBacktickPath,
  isLocalFileHref,
  resolveRelativeFilePath,
  slugifyHeading,
} from '../../lib/path-linkifier.js';
import {
  MAX_HIGHLIGHT_TOTAL_LINES,
  renderHighlightedLine,
} from '../../lib/syntax-highlight.js';
import { getSharedApiClient } from '../../stores/app-store.js';

export interface MarkdownViewProps {
  readonly content: string;
  readonly className?: string;
  /** Optional base file path (e.g. `docs/design/README.md`) for resolving relative links & images. */
  readonly baseFilePath?: string;
  /** Workspace & channel context for `<AuthenticatedWorkspaceImage />` Bearer blob fetching. */
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  /** Known workspace filenames (root + diff + session) for single-segment backtick path chips. */
  readonly knownFiles?: ReadonlySet<string>;
  readonly knownTopLevelDirs?: ReadonlySet<string>;
  /** Callback when user clicks a local file link or clickable backtick path chip. */
  readonly onOpenFilePath?: (rawTargetPath: string) => void;
}

const ALLOWED_LINK_PROTOCOLS = ['http:', 'https:', 'mailto:'];

export function isSafeMarkdownHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\') || trimmed.startsWith('\\')) {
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
  // Allow file:/// and Windows drive paths (D:/...) as safe local workbench targets
  if (/^file:\/\//i.test(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return true;
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) {
    return !/[\x00-\x20]/.test(trimmed);
  }
  const scheme = trimmed.slice(0, colonIdx + 1).toLowerCase();
  if (ALLOWED_LINK_PROTOCOLS.includes(scheme)) {
    return true;
  }
  // Allow `path/file.ts:42` style line suffixes
  const afterColon = trimmed.slice(colonIdx + 1);
  if (/^\d+(?::\d+)?$/.test(afterColon)) {
    return !/[\x00-\x20]/.test(trimmed);
  }
  return false;
}

interface AuthenticatedWorkspaceImageProps {
  readonly workspaceId: string;
  readonly channelId?: string | null;
  readonly filePath: string;
  readonly alt: string;
}

export function AuthenticatedWorkspaceImage({
  workspaceId,
  channelId,
  filePath,
  alt,
}: AuthenticatedWorkspaceImageProps): ReactElement {
  const cacheKey = `${workspaceId}:${channelId ?? ''}:${filePath}`;
  const [srcUrl, setSrcUrl] = useState<string | null>(() => getCachedBlobObjectUrl(cacheKey) ?? null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const cached = getCachedBlobObjectUrl(cacheKey);
    if (cached !== undefined) {
      setSrcUrl(cached);
      setErrorMsg(null);
      return;
    }
    let cancelled = false;
    setErrorMsg(null);
    void getSharedApiClient()
      .getWorkspaceFileBlob(workspaceId, {
        ...(channelId ? { channelId } : {}),
        path: filePath,
      })
      .then(({ blob }) => {
        if (cancelled) {
          return;
        }
        const url = putCachedBlobObjectUrl(cacheKey, blob);
        setSrcUrl(url);
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : '图片加载失败');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, workspaceId, channelId, filePath]);

  if (errorMsg !== null) {
    return (
      <span className="md-image-fallback" role="img" aria-label={alt || filePath}>
        [图片无法加载: {alt || filePath}]
      </span>
    );
  }
  if (srcUrl === null) {
    return <span className="md-image-loading">加载图片中…</span>;
  }
  return <img className="md-workspace-img" src={srcUrl} alt={alt} loading="lazy" />;
}

interface InlineRenderContext {
  readonly baseFilePath?: string;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly knownFiles?: ReadonlySet<string>;
  readonly knownTopLevelDirs?: ReadonlySet<string>;
  readonly onOpenFilePath?: (rawTargetPath: string) => void;
}

function resolveTargetWithBase(rawHref: string, baseFilePath?: string): string {
  const trimmed = rawHref.trim();
  if (
    baseFilePath !== undefined &&
    baseFilePath.length > 0 &&
    !trimmed.startsWith('/') &&
    !/^file:\/\//i.test(trimmed) &&
    !/^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    const hashIdx = trimmed.indexOf('#');
    const pathPart = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
    return `${resolveRelativeFilePath(baseFilePath, pathPart)}${hashPart}`;
  }
  return trimmed;
}

function renderInlineMarkdown(
  text: string,
  keyPrefix: string,
  ctx: InlineRenderContext,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRegex =
    /(!\[[^\]\n]*\]\([^)\n]+\))|(`[^`]+`)|(\*\*[^*\n]+?\*\*)|((?<![A-Za-z0-9_])__[^\s_](?:(?:[^\n_]|(?<=[A-Za-z0-9_])_(?=[A-Za-z0-9_]))*?[^\s_])?__(?![A-Za-z0-9_]))|(\[[^\]\n]+\]\([^)\n]+\))|(\*[^*\n]+?\*)|((?<![A-Za-z0-9_])_[^\s_](?:(?:[^\n_]|(?<=[A-Za-z0-9_])_(?=[A-Za-z0-9_]))*?[^\s_])?_(?![A-Za-z0-9_]))|(~~[^~\n]+~~)/g;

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
      // Image ![alt](src)
      const sep = full.indexOf('](');
      const alt = full.slice(2, sep);
      const rawSrc = full.slice(sep + 2, -1).trim();
      if (/^https?:\/\//i.test(rawSrc)) {
        nodes.push(
          <img key={key} className="md-workspace-img" src={rawSrc} alt={alt} loading="lazy" />,
        );
      } else if (isLocalFileHref(rawSrc) && ctx.workspaceId) {
        const resolved = resolveTargetWithBase(rawSrc, ctx.baseFilePath);
        nodes.push(
          <AuthenticatedWorkspaceImage
            key={key}
            workspaceId={ctx.workspaceId}
            channelId={ctx.channelId}
            filePath={resolved}
            alt={alt}
          />,
        );
      } else {
        nodes.push(
          <span key={key} className="md-image-fallback">
            [{alt || rawSrc}]
          </span>,
        );
      }
    } else if (match[2] !== undefined) {
      // Inline code `...` — upgrade to clickable path chip if it passes high-accuracy linkifier
      const codeText = full.slice(1, -1);
      if (
        ctx.onOpenFilePath !== undefined &&
        isClickableBacktickPath(codeText, ctx.knownFiles, ctx.knownTopLevelDirs)
      ) {
        const target = resolveTargetWithBase(codeText, ctx.baseFilePath);
        nodes.push(
          <button
            key={key}
            type="button"
            className="md-file-chip mono"
            title={`在工作台打开 ${codeText}`}
            onClick={(ev) => {
              ev.stopPropagation();
              ctx.onOpenFilePath?.(target);
            }}
          >
            {codeText}
          </button>,
        );
      } else {
        nodes.push(<code key={key}>{codeText}</code>);
      }
    } else if (match[3] !== undefined || match[4] !== undefined) {
      nodes.push(
        <strong key={key}>{renderInlineMarkdown(full.slice(2, -2), key, ctx)}</strong>,
      );
    } else if (match[5] !== undefined) {
      // Link [label](href)
      const sep = full.indexOf('](');
      const label = full.slice(1, sep);
      const rawHref = full.slice(sep + 2, -1).trim();
      if (rawHref.startsWith('#')) {
        const anchorId = rawHref.slice(1);
        nodes.push(
          <a
            key={key}
            href={rawHref}
            className="md-anchor-link"
            onClick={(ev: MouseEvent<HTMLAnchorElement>) => {
              ev.preventDefault();
              if (typeof globalThis.document !== 'undefined') {
                const targetEl = globalThis.document.getElementById(anchorId);
                targetEl?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
              }
            }}
          >
            {renderInlineMarkdown(label, `${key}-lbl`, ctx)}
          </a>,
        );
      } else if (ctx.onOpenFilePath !== undefined && isLocalFileHref(rawHref)) {
        const resolved = resolveTargetWithBase(rawHref, ctx.baseFilePath);
        nodes.push(
          <a
            key={key}
            href={rawHref}
            className="md-local-file-link"
            title={`在工作台打开 ${rawHref}`}
            onClick={(ev: MouseEvent<HTMLAnchorElement>) => {
              ev.preventDefault();
              ev.stopPropagation();
              ctx.onOpenFilePath?.(resolved);
            }}
          >
            {renderInlineMarkdown(label, `${key}-lbl`, ctx)}
          </a>,
        );
      } else if (isSafeMarkdownHref(rawHref)) {
        nodes.push(
          <a key={key} href={rawHref} target="_blank" rel="noopener noreferrer">
            {renderInlineMarkdown(label, `${key}-lbl`, ctx)}
          </a>,
        );
      } else {
        nodes.push(<span key={key}>{label}</span>);
      }
    } else if (match[6] !== undefined || match[7] !== undefined) {
      nodes.push(<em key={key}>{renderInlineMarkdown(full.slice(1, -1), key, ctx)}</em>);
    } else if (match[8] !== undefined) {
      nodes.push(<del key={key}>{renderInlineMarkdown(full.slice(2, -2), key, ctx)}</del>);
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

type TableAlignment = 'left' | 'center' | 'right' | null;

interface ListItemNode {
  readonly text: string;
  readonly checked?: boolean;
  readonly children: ListItemNode[];
  readonly ordered: boolean;
}

type MarkdownBlock =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly text: string }
  | { readonly kind: 'code'; readonly language: string; readonly code: string }
  | { readonly kind: 'blockquote'; readonly lines: readonly string[] }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly ListItemNode[] }
  | {
      readonly kind: 'table';
      readonly headers: readonly string[];
      readonly alignments: readonly TableAlignment[];
      readonly rows: readonly (readonly string[])[];
    }
  | { readonly kind: 'hr' }
  | { readonly kind: 'paragraph'; readonly text: string };

function splitTableRow(line: string): string[] {
  let working = line.trim();
  if (working.startsWith('|')) {
    working = working.slice(1);
  }
  if (working.endsWith('|') && !working.endsWith('\\|')) {
    working = working.slice(0, -1);
  }
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < working.length; i += 1) {
    const ch = working[i]!;
    if (ch === '\\' && working[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparatorLine(line: string): TableAlignment[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) {
    return null;
  }
  if (!/^\|?[\s:|-]+\|?$/.test(trimmed)) {
    return null;
  }
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) {
    return null;
  }
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    const c = cell.trim();
    if (!/^:?-{1,}:?$/.test(c)) {
      return null;
    }
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) {
      alignments.push('center');
    } else if (right) {
      alignments.push('right');
    } else if (left) {
      alignments.push('left');
    } else {
      alignments.push(null);
    }
  }
  return alignments;
}

function matchListLine(
  line: string,
): { readonly indent: number; readonly ordered: boolean; readonly text: string; readonly checked?: boolean } | null {
  const ulMatch = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (ulMatch !== null) {
    const indent = (ulMatch[1] ?? '').replace(/\t/g, '  ').length;
    const rawText = ulMatch[2] ?? '';
    const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(rawText);
    if (taskMatch !== null) {
      return {
        indent,
        ordered: false,
        checked: taskMatch[1]!.toLowerCase() === 'x',
        text: taskMatch[2] ?? '',
      };
    }
    return { indent, ordered: false, text: rawText };
  }
  const olMatch = /^(\s*)\d+\.\s+(.*)$/.exec(line);
  if (olMatch !== null) {
    const indent = (olMatch[1] ?? '').replace(/\t/g, '  ').length;
    return { indent, ordered: true, text: olMatch[2] ?? '' };
  }
  return null;
}

function parseNestedList(
  lines: readonly string[],
  startIdx: number,
): { readonly block: Extract<MarkdownBlock, { kind: 'list' }>; readonly nextIdx: number } {
  const first = matchListLine(lines[startIdx] ?? '')!;
  const rootItems: ListItemNode[] = [];
  const stack: Array<{ readonly indent: number; readonly list: ListItemNode[] }> = [
    { indent: first.indent, list: rootItems },
  ];

  let i = startIdx;
  while (i < lines.length) {
    const m = matchListLine(lines[i] ?? '');
    if (m === null) {
      break;
    }
    // If same indent level switches between ordered/unordered, start a new block
    if (m.indent <= first.indent && m.ordered !== first.ordered && rootItems.length > 0) {
      break;
    }

    const node: ListItemNode = {
      text: m.text,
      ...(m.checked !== undefined ? { checked: m.checked } : {}),
      children: [],
      ordered: m.ordered,
    };

    while (stack.length > 1 && m.indent < stack[stack.length - 1]!.indent) {
      stack.pop();
    }

    const top = stack[stack.length - 1]!;
    if (m.indent > top.indent && top.list.length > 0) {
      const parentItem = top.list[top.list.length - 1]!;
      parentItem.children.push(node);
      stack.push({ indent: m.indent, list: parentItem.children });
    } else {
      top.list.push(node);
    }
    i += 1;
  }

  return {
    block: { kind: 'list', ordered: first.ordered, items: rootItems },
    nextIdx: i,
  };
}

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

    // GFM table detection: current line has `|` and next line is a valid separator row
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const alignments = parseTableSeparatorLine(lines[i + 1] ?? '');
      if (alignments !== null) {
        const headers = splitTableRow(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length) {
          const rowLine = (lines[i] ?? '').trim();
          if (rowLine.length === 0 || !rowLine.includes('|')) {
            break;
          }
          rows.push(splitTableRow(rowLine));
          i += 1;
        }
        blocks.push({ kind: 'table', headers, alignments, rows });
        continue;
      }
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

    if (matchListLine(line) !== null) {
      const { block, nextIdx } = parseNestedList(lines, i);
      blocks.push(block);
      i = nextIdx;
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
        matchListLine(current) !== null ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(curTrimmed) ||
        (curTrimmed.includes('|') &&
          i + 1 < lines.length &&
          parseTableSeparatorLine(lines[i + 1] ?? '') !== null)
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
  id: string | undefined,
  children: ReactNode,
  key: string,
): ReactElement {
  switch (level) {
    case 1:
      return <h1 key={key} id={id}>{children}</h1>;
    case 2:
      return <h2 key={key} id={id}>{children}</h2>;
    case 3:
      return <h3 key={key} id={id}>{children}</h3>;
    case 4:
      return <h4 key={key} id={id}>{children}</h4>;
    case 5:
      return <h5 key={key} id={id}>{children}</h5>;
    case 6:
      return <h6 key={key} id={id}>{children}</h6>;
  }
}

function renderListItems(
  items: readonly ListItemNode[],
  ordered: boolean,
  keyPrefix: string,
  ctx: InlineRenderContext,
): ReactElement {
  const ListTag = ordered ? 'ol' : 'ul';
  const isTaskList = items.some((item) => item.checked !== undefined);
  return (
    <ListTag className={isTaskList ? 'md-task-list' : undefined}>
      {items.map((item, itemIdx) => {
        const itemKey = `${keyPrefix}-li-${itemIdx}`;
        const childOrdered = item.children[0]?.ordered ?? false;
        return (
          <li
            key={itemKey}
            className={item.checked !== undefined ? 'md-task-item' : undefined}
          >
            {item.checked !== undefined ? (
              <input
                type="checkbox"
                className="md-task-checkbox"
                checked={item.checked}
                readOnly
                disabled
                aria-label={item.checked ? '已完成任务项' : '未完成任务项'}
              />
            ) : null}
            <span>{renderInlineMarkdown(item.text, itemKey, ctx)}</span>
            {item.children.length > 0
              ? renderListItems(item.children, childOrdered, `${itemKey}-sub`, ctx)
              : null}
          </li>
        );
      })}
    </ListTag>
  );
}

export function MarkdownView({
  content,
  className,
  baseFilePath,
  workspaceId,
  channelId,
  knownFiles,
  knownTopLevelDirs,
  onOpenFilePath,
}: MarkdownViewProps): ReactElement {
  const blocks = parseMarkdownBlocks(content);
  const classes = className ? `markdown-view ${className}` : 'markdown-view';
  const inlineCtx: InlineRenderContext = {
    baseFilePath,
    workspaceId,
    channelId,
    knownFiles,
    knownTopLevelDirs,
    onOpenFilePath,
  };
  const usedSlugs = new Map<string, number>();

  return (
    <div className={classes}>
      {blocks.map((block, index) => {
        const key = `md-${index}`;
        switch (block.kind) {
          case 'heading': {
            const rawSlug = slugifyHeading(block.text);
            let slug: string | undefined;
            if (rawSlug.length > 0) {
              const seen = usedSlugs.get(rawSlug) ?? 0;
              usedSlugs.set(rawSlug, seen + 1);
              slug = seen === 0 ? rawSlug : `${rawSlug}-${seen}`;
            }
            return renderHeading(
              block.level,
              slug,
              renderInlineMarkdown(block.text, key, inlineCtx),
              key,
            );
          }
          case 'code': {
            const codeLines = block.code.split('\n');
            const enableHighlight =
              block.language.length > 0 && codeLines.length <= MAX_HIGHLIGHT_TOTAL_LINES;
            return (
              <pre key={key} data-language={block.language || undefined}>
                <code>
                  {enableHighlight
                    ? codeLines.map((line, lIdx) => (
                        <Fragment key={`${key}-cl-${lIdx}`}>
                          {lIdx > 0 ? '\n' : null}
                          {renderHighlightedLine(line, block.language, `${key}-cl-${lIdx}`)}
                        </Fragment>
                      ))
                    : block.code}
                </code>
              </pre>
            );
          }
          case 'table':
            return (
              <div
                key={key}
                className="md-table-wrapper"
                tabIndex={0}
                role="region"
                aria-label="数据表格"
              >
                <table className="md-table">
                  <thead>
                    <tr>
                      {block.headers.map((header, colIdx) => (
                        <th
                          key={`${key}-th-${colIdx}`}
                          style={
                            block.alignments[colIdx]
                              ? { textAlign: block.alignments[colIdx]! }
                              : undefined
                          }
                        >
                          {renderInlineMarkdown(header, `${key}-th-${colIdx}`, inlineCtx)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rowIdx) => (
                      <tr key={`${key}-tr-${rowIdx}`}>
                        {block.headers.map((_, colIdx) => (
                          <td
                            key={`${key}-td-${rowIdx}-${colIdx}`}
                            style={
                              block.alignments[colIdx]
                                ? { textAlign: block.alignments[colIdx]! }
                                : undefined
                            }
                          >
                            {renderInlineMarkdown(
                              row[colIdx] ?? '',
                              `${key}-td-${rowIdx}-${colIdx}`,
                              inlineCtx,
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'blockquote':
            return (
              <blockquote key={key}>
                {block.lines.map((line, lineIdx) => (
                  <Fragment key={`${key}-q-${lineIdx}`}>
                    {lineIdx > 0 ? <br /> : null}
                    {renderInlineMarkdown(line, `${key}-q-${lineIdx}`, inlineCtx)}
                  </Fragment>
                ))}
              </blockquote>
            );
          case 'list':
            return (
              <Fragment key={key}>
                {renderListItems(block.items, block.ordered, key, inlineCtx)}
              </Fragment>
            );
          case 'hr':
            return <hr key={key} />;
          case 'paragraph': {
            const lines = block.text.split('\n');
            return (
              <p key={key}>
                {lines.map((line, lineIdx) => (
                  <Fragment key={`${key}-p-${lineIdx}`}>
                    {lineIdx > 0 ? <br /> : null}
                    {renderInlineMarkdown(line, `${key}-p-${lineIdx}`, inlineCtx)}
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
