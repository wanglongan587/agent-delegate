import { Check, Copy } from 'lucide-react';
import {
  Children,
  type ComponentPropsWithoutRef,
  Fragment,
  isValidElement,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useState,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  getCachedBlobObjectUrl,
  putCachedBlobObjectUrl,
} from '../../lib/api-client.js';
import {
  isClickableBacktickPath,
  isLocalFileHref,
  parseFileTarget,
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
  /** Optional subtask / run context for worktree-scoped image fetching. */
  readonly subtaskId?: string;
  readonly runId?: string;
  /** Whether this Markdown content is currently streaming live (enables unclosed syntax stabilization). */
  readonly isStreaming?: boolean;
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
  if (/[\x00-\x1F\x7F]/.test(trimmed)) {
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
    return !/[\x00-\x1F\x7F]/.test(trimmed);
  }
  const scheme = trimmed.slice(0, colonIdx + 1).toLowerCase();
  if (ALLOWED_LINK_PROTOCOLS.includes(scheme)) {
    return true;
  }
  // Allow `path/file.ts:42` style line suffixes
  const afterColon = trimmed.slice(colonIdx + 1);
  if (/^\d+(?::\d+)?$/.test(afterColon)) {
    return !/[\x00-\x1F\x7F]/.test(trimmed);
  }
  return false;
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function codexMarkdownUrlTransform(rawHref: string): string {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0 || /[\x00-\x20]/.test(trimmed)) {
    return '';
  }
  const decoded = safeDecode(trimmed);
  for (const c of [trimmed, decoded]) {
    if (/[\x00-\x1F\x7F]/.test(c)) {
      return '';
    }
    if (c.startsWith('//') || c.startsWith('/\\') || c.startsWith('\\')) {
      return '';
    }
    if (/^(?:javascript|vbscript|data|blob):/i.test(c.replace(/\s+/g, ''))) {
      return '';
    }
  }
  if (!isSafeMarkdownHref(decoded)) {
    return '';
  }
  if (/^(?:https?:|mailto:)/i.test(trimmed)) {
    return trimmed;
  }
  return decoded;
}

export function stabilizeStreamingMarkdown(content: string, isStreaming = false): string {
  if (!isStreaming || content.length === 0) {
    return content;
  }
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    }
  }
  if (inFence) {
    return `${normalized}\n\`\`\``;
  }

  let lastLine = lines[lines.length - 1] ?? '';
  // Replace trailing unclosed [label](partialUrl with plain label to avoid raw URL flicker
  lastLine = lastLine.replace(/!?\[([^\]\n]*)\]\([^)\n]*$/, '$1');

  // Count backticks on the last line and close if unclosed
  let backtickCount = 0;
  for (let i = 0; i < lastLine.length; i += 1) {
    if (lastLine[i] === '`') {
      backtickCount += 1;
    }
  }
  if (backtickCount % 2 === 1) {
    lastLine += '`';
  } else {
    // Only close unclosed ** outside inline code spans
    let inCode = false;
    let boldCount = 0;
    for (let i = 0; i < lastLine.length; i += 1) {
      if (lastLine[i] === '`') {
        inCode = !inCode;
        continue;
      }
      if (!inCode && lastLine[i] === '*' && lastLine[i + 1] === '*') {
        boldCount += 1;
        i += 1;
      }
    }
    if (boldCount % 2 === 1) {
      lastLine += '**';
    }
  }

  lines[lines.length - 1] = lastLine;
  return lines.join('\n');
}

interface AuthenticatedWorkspaceImageProps {
  readonly workspaceId: string;
  readonly channelId?: string | null;
  readonly subtaskId?: string;
  readonly runId?: string;
  readonly filePath: string;
  readonly alt: string;
}

export function AuthenticatedWorkspaceImage({
  workspaceId,
  channelId,
  subtaskId,
  runId,
  filePath,
  alt,
}: AuthenticatedWorkspaceImageProps): ReactElement {
  const cacheKey = `${workspaceId}:${channelId ?? ''}:${subtaskId ?? ''}:${runId ?? ''}:${filePath}`;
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
        ...(subtaskId ? { subtaskId } : {}),
        ...(runId ? { runId } : {}),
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
  }, [cacheKey, workspaceId, channelId, subtaskId, runId, filePath]);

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

function extractPlainText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractPlainText).join('');
  }
  if (isValidElement(node)) {
    if (node.type === 'img') {
      return '';
    }
    const props = node.props as { readonly children?: ReactNode };
    return extractPlainText(props.children);
  }
  return Children.toArray(node).map(extractPlainText).join('');
}

interface HastNodeLike {
  readonly type?: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly properties?: { readonly className?: readonly (string | number)[] };
  readonly children?: readonly HastNodeLike[];
}

function extractHastCodeInfo(preNode: HastNodeLike | undefined): {
  readonly language: string;
  readonly code: string;
} {
  if (!preNode?.children || preNode.children.length === 0) {
    return { language: '', code: '' };
  }
  const codeNode =
    preNode.children.find((c) => c.type === 'element' && c.tagName === 'code') ??
    preNode.children[0];
  if (!codeNode) {
    return { language: '', code: '' };
  }
  const classList = codeNode.properties?.className ?? [];
  let language = '';
  for (const cls of classList) {
    if (typeof cls === 'string' && cls.startsWith('language-')) {
      language = cls.slice('language-'.length).trim();
      break;
    }
  }
  const collectText = (n: HastNodeLike): string => {
    if (n.type === 'text' && typeof n.value === 'string') {
      return n.value;
    }
    if (Array.isArray(n.children)) {
      return n.children.map(collectText).join('');
    }
    return '';
  };
  const raw = collectText(codeNode).replace(/\n$/, '');
  return { language, code: raw };
}

function copyCodeToClipboard(text: string): Promise<boolean> {
  if (
    typeof globalThis.navigator !== 'undefined' &&
    globalThis.navigator.clipboard !== undefined &&
    typeof globalThis.navigator.clipboard.writeText === 'function'
  ) {
    return globalThis.navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  return Promise.resolve(false);
}

interface FencedCodeCardProps {
  readonly language: string;
  readonly code: string;
}

function FencedCodeCard({ language, code }: FencedCodeCardProps): ReactElement {
  const [copied, setCopied] = useState(false);
  const codeLines = code.split('\n');
  const enableHighlight =
    language.length > 0 && codeLines.length <= MAX_HIGHLIGHT_TOTAL_LINES;

  async function handleCopy(): Promise<void> {
    const ok = await copyCodeToClipboard(code);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  }

  return (
    <div className="md-code-card">
      <div className="md-code-card-header">
        <span className="md-code-card-lang">{language || 'text'}</span>
        <button
          type="button"
          className="md-code-card-copy"
          aria-label={copied ? '已复制代码' : '复制代码'}
          onClick={() => {
            void handleCopy();
          }}
        >
          {copied ? <Check size={14} strokeWidth={1.5} /> : <Copy size={14} strokeWidth={1.5} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre data-language={language || undefined}>
        <code>
          {enableHighlight
            ? codeLines.map((line, idx) => (
                <Fragment key={`cl-${idx}`}>
                  {idx > 0 ? '\n' : null}
                  {renderHighlightedLine(line, language, `cl-${idx}`)}
                </Fragment>
              ))
            : code}
        </code>
      </pre>
    </div>
  );
}

export function MarkdownView({
  content,
  className,
  baseFilePath,
  workspaceId,
  channelId,
  subtaskId,
  runId,
  isStreaming = false,
  knownFiles,
  knownTopLevelDirs,
  onOpenFilePath,
}: MarkdownViewProps): ReactElement {
  const classes = className ? `markdown-view ${className}` : 'markdown-view';
  const renderedContent = stabilizeStreamingMarkdown(content, isStreaming);

  // Per-render slug deduplication map (strictly local to each render invocation)
  // Per-render WeakMap caches the HAST node -> id mapping so React StrictMode double-invocations remain idempotent.
  const usedSlugs = new Map<string, number>();
  const allocatedNodeIds = new WeakMap<object, string>();

  function allocateHeadingId(node: object | undefined, children: ReactNode): string | undefined {
    if (node !== undefined) {
      const cached = allocatedNodeIds.get(node);
      if (cached !== undefined) {
        return cached;
      }
    }
    const plain = extractPlainText(children);
    const rawSlug = slugifyHeading(plain);
    if (rawSlug.length === 0) {
      return undefined;
    }
    const seen = usedSlugs.get(rawSlug) ?? 0;
    usedSlugs.set(rawSlug, seen + 1);
    const id = seen === 0 ? rawSlug : `${rawSlug}-${seen}`;
    if (node !== undefined) {
      allocatedNodeIds.set(node, id);
    }
    return id;
  }

  const components: Components = {
    h1({ node, children }) {
      const id = allocateHeadingId(node, children);
      return <h1 id={id}>{children}</h1>;
    },
    h2({ node, children }) {
      const id = allocateHeadingId(node, children);
      return <h2 id={id}>{children}</h2>;
    },
    h3({ node, children }) {
      const id = allocateHeadingId(node, children);
      return <h3 id={id}>{children}</h3>;
    },
    h4({ node, children }) {
      const id = allocateHeadingId(node, children);
      return <h4 id={id}>{children}</h4>;
    },
    h5({ node, children }) {
      const id = allocateHeadingId(node, children);
      return <h5 id={id}>{children}</h5>;
    },
    h6({ node, children }) {
      const id = allocateHeadingId(node, children);
      return <h6 id={id}>{children}</h6>;
    },
    a({ href, children }) {
      const rawHref = typeof href === 'string' ? href.trim() : '';
      // Branch 1: Empty href (blocked by urlTransform) -> plain <span>
      if (rawHref.length === 0) {
        return <span>{children}</span>;
      }
      // Branch 2: In-document anchor #...
      if (rawHref.startsWith('#')) {
        const anchorId = rawHref.slice(1);
        return (
          <a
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
            {children}
          </a>
        );
      }
      // Branch 3: External http / https / mailto
      if (/^(?:https?:|mailto:)/i.test(rawHref)) {
        return (
          <a href={rawHref} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        );
      }
      // Branch 4: Local workbench file link (already single-decoded by codexMarkdownUrlTransform; DO NOT decode again)
      if (isLocalFileHref(rawHref)) {
        const resolvedTarget = resolveTargetWithBase(rawHref, baseFilePath);
        const parsed = parseFileTarget(rawHref);
        const labelText = extractPlainText(children);
        let lineSuffix = '';
        if (parsed.lineStart !== undefined) {
          const lineStr = String(parsed.lineStart);
          const hasLineInLabel =
            labelText.includes(`:${lineStr}`) ||
            labelText.includes(`#L${lineStr}`) ||
            labelText.includes(`#l${lineStr}`) ||
            new RegExp(`\\blines?\\s+${lineStr}\\b`, 'i').test(labelText);
          if (!hasLineInLabel) {
            lineSuffix =
              parsed.lineEnd !== undefined && parsed.lineEnd !== parsed.lineStart
                ? ` (lines ${parsed.lineStart}–${parsed.lineEnd})`
                : ` (line ${parsed.lineStart})`;
          }
        }
        return (
          <a
            href={rawHref}
            className="md-local-file-link codex-file-link"
            title={`在工作台打开 ${resolvedTarget}`}
            onClick={(ev: MouseEvent<HTMLAnchorElement>) => {
              ev.preventDefault();
              ev.stopPropagation();
              onOpenFilePath?.(resolvedTarget);
            }}
          >
            <span className="codex-file-glyph mono" aria-hidden="true">
              {'‹/›'}
            </span>
            <span>{children}</span>
            {lineSuffix ? <span>{lineSuffix}</span> : null}
          </a>
        );
      }
      // Branch 5: Fallback -> plain <span> (never emit unaudited <a>)
      return <span>{children}</span>;
    },
    code({ node, className: codeClassName, children }) {
      const isBlock =
        (typeof codeClassName === 'string' && codeClassName.includes('language-')) ||
        (typeof children === 'string' && children.includes('\n')) ||
        (node?.position !== undefined &&
          node.position.start.line !== node.position.end.line);
      if (isBlock) {
        return <code className={codeClassName}>{children}</code>;
      }
      const trimmed = extractPlainText(children).trim();
      if (
        trimmed.length > 0 &&
        isClickableBacktickPath(trimmed, knownFiles, knownTopLevelDirs)
      ) {
        const resolvedTarget = resolveTargetWithBase(trimmed, baseFilePath);
        return (
          <button
            type="button"
            className="md-file-chip codex-file-link"
            title={`在工作台打开 ${trimmed}`}
            onClick={(ev) => {
              ev.stopPropagation();
              onOpenFilePath?.(resolvedTarget);
            }}
          >
            {trimmed}
          </button>
        );
      }
      return <code className={codeClassName}>{children}</code>;
    },
    pre({ node, children }) {
      const { language, code } = extractHastCodeInfo(node as unknown as HastNodeLike | undefined);
      if (code.length > 0 || language.length > 0) {
        return <FencedCodeCard language={language} code={code} />;
      }
      return <pre>{children}</pre>;
    },
    table({ children }) {
      return (
        <div
          className="md-table-wrapper markdown-table-wrap"
          tabIndex={0}
          role="region"
          aria-label="数据表格"
        >
          <table className="md-table">{children}</table>
        </div>
      );
    },
    ul({ className: ulClassName, children }) {
      const isTask = typeof ulClassName === 'string' && ulClassName.includes('contains-task-list');
      const merged = isTask
        ? `${ulClassName} md-task-list`
        : ulClassName;
      return <ul className={merged}>{children}</ul>;
    },
    li({ className: liClassName, children }) {
      const isTask = typeof liClassName === 'string' && liClassName.includes('task-list-item');
      const merged = isTask
        ? `${liClassName} md-task-item`
        : liClassName;
      return <li className={merged}>{children}</li>;
    },
    input(props: ComponentPropsWithoutRef<'input'>) {
      if (props.type === 'checkbox') {
        const isChecked = Boolean(props.checked);
        return (
          <input
            type="checkbox"
            className="md-task-checkbox"
            checked={isChecked}
            readOnly
            disabled
            aria-label={isChecked ? '已完成任务项' : '未完成任务项'}
          />
        );
      }
      return <input {...props} />;
    },
    img({ src, alt }) {
      const rawSrc = typeof src === 'string' ? src.trim() : '';
      const altText = typeof alt === 'string' ? alt : '';
      if (rawSrc.length === 0) {
        return <span className="md-image-fallback">[{altText}]</span>;
      }
      if (/^https?:\/\//i.test(rawSrc)) {
        return <img className="md-workspace-img" src={rawSrc} alt={altText} loading="lazy" />;
      }
      if (isLocalFileHref(rawSrc) && workspaceId) {
        const resolved = resolveTargetWithBase(rawSrc, baseFilePath);
        return (
          <AuthenticatedWorkspaceImage
            workspaceId={workspaceId}
            channelId={channelId}
            subtaskId={subtaskId}
            runId={runId}
            filePath={resolved}
            alt={altText}
          />
        );
      }
      return <span className="md-image-fallback">[{altText || rawSrc}]</span>;
    },
  };

  return (
    <div className={classes}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={codexMarkdownUrlTransform}
        components={components}
      >
        {renderedContent}
      </ReactMarkdown>
    </div>
  );
}
