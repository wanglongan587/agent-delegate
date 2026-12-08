import { FileDiff, FileText, FolderSearch } from 'lucide-react';
import { type MouseEvent, type ReactElement, useEffect, useRef, useState } from 'react';

export interface WorkTraceStep {
  readonly kind: string;
  readonly text: string;
  readonly status?: 'running' | 'finished';
  readonly isError?: boolean;
}

export interface WorkTraceProps {
  readonly turnKey?: string | number;
  readonly isRunning?: boolean;
  readonly hasError?: boolean;
  readonly hasPendingPermission?: boolean;
  readonly summary?: string;
  readonly liveLine?: string;
  readonly steps?: readonly WorkTraceStep[];
  readonly thinkingText?: string | null;
  readonly inspectedFiles?: readonly string[];
  readonly editedFiles?: readonly string[];
  readonly defaultOpen?: boolean;
  readonly onSelectInspectedFile?: (filePath: string) => void;
  readonly onSelectEditedFile?: (filePath: string) => void;
}

export function WorkTrace({
  turnKey,
  isRunning = false,
  hasError = false,
  hasPendingPermission = false,
  summary,
  liveLine,
  steps = [],
  thinkingText,
  inspectedFiles = [],
  editedFiles = [],
  defaultOpen = false,
  onSelectInspectedFile,
  onSelectEditedFile,
}: WorkTraceProps): ReactElement | null {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const prevTurnKeyRef = useRef(turnKey);
  const prevRunningRef = useRef(isRunning);

  useEffect(() => {
    if (prevTurnKeyRef.current !== turnKey) {
      prevTurnKeyRef.current = turnKey;
      setManualOpen(null);
    }
  }, [turnKey]);

  useEffect(() => {
    if (prevRunningRef.current && !isRunning) {
      setManualOpen(null);
    }
    prevRunningRef.current = isRunning;
  }, [isRunning]);

  const trimmedThinking = thinkingText?.trim() ?? '';
  const hasContent =
    isRunning ||
    hasError ||
    hasPendingPermission ||
    steps.length > 0 ||
    trimmedThinking.length > 0 ||
    inspectedFiles.length > 0 ||
    editedFiles.length > 0;

  if (!hasContent) {
    return null;
  }

  // 4-state fold priority:
  // 1) manualOpen !== null
  // 2) hasError || hasPendingPermission
  // 3) isRunning
  // 4) completed defaultOpen (false by default)
  const isOpen =
    manualOpen !== null
      ? manualOpen
      : hasError || hasPendingPermission
        ? true
        : isRunning
          ? true
          : defaultOpen;

  const toolStepCount = steps.filter((s) => s.kind !== 'think' && s.kind !== 'thought').length;
  const fallbackSummary = isRunning
    ? '正在执行推理与工具调用…'
    : hasError
      ? '执行遇到异常，点击查看轨迹'
      : hasPendingPermission
        ? '等待人工权限裁决'
        : toolStepCount > 0
          ? `已完成 · ${toolStepCount} 次工具调用`
          : inspectedFiles.length > 0
            ? `已查看 ${inspectedFiles.length} 个文件`
            : '思考过程与执行轨迹';

  const resolvedSummary = summary && summary.trim().length > 0 ? summary : fallbackSummary;
  const resolvedLiveLine =
    liveLine && liveLine.trim().length > 0
      ? liveLine
      : steps.length > 0
        ? `${steps[steps.length - 1]?.kind ?? 'step'}: ${steps[steps.length - 1]?.text ?? ''}`
        : resolvedSummary;

  function handleSummaryClick(event: MouseEvent<HTMLElement>): void {
    event.preventDefault();
    setManualOpen(!isOpen);
  }

  function handleToggleButtonClick(event: MouseEvent<HTMLButtonElement>): void {
    event.preventDefault();
    event.stopPropagation();
    setManualOpen(!isOpen);
  }

  return (
    <details className="work-trace" open={isOpen}>
      <summary onClick={handleSummaryClick}>
        {isRunning ? (
          <>
            <span className="status-dot status-dot--run status-dot--pulse" aria-hidden="true" />
            <span className="work-trace-live">{resolvedLiveLine}</span>
            <span
              className="accent-text"
              style={{ fontSize: 'var(--fs-code)', fontWeight: 500, flexShrink: 0 }}
            >
              执行中
            </span>
          </>
        ) : hasError ? (
          <>
            <span className="status-dot status-dot--err" aria-hidden="true" />
            <span style={{ flex: 1 }}>{resolvedSummary}</span>
          </>
        ) : hasPendingPermission ? (
          <>
            <span className="status-dot status-dot--warn" aria-hidden="true" />
            <span style={{ flex: 1 }}>{resolvedSummary}</span>
          </>
        ) : inspectedFiles.length > 0 && steps.length === 0 && trimmedThinking.length === 0 ? (
          <>
            <FolderSearch size={14} strokeWidth={1.5} />
            <span style={{ flex: 1 }}>{resolvedSummary}</span>
          </>
        ) : (
          <>
            <span className="status-dot status-dot--ok" aria-hidden="true" />
            <span style={{ flex: 1 }}>{resolvedSummary}</span>
          </>
        )}
        <button
          type="button"
          className="btn btn-ghost btn-sm work-trace-toggle"
          aria-expanded={isOpen}
          onClick={handleToggleButtonClick}
        >
          {isOpen ? '收起' : '展开'}
        </button>
      </summary>

      <div className="work-trace-steps">
        {steps.map((step, index) => (
          <div key={`${step.kind}-${index}`} className="work-trace-step">
            <span className="work-trace-kind">{step.kind}</span>
            <span className={step.isError ? 'text-danger' : undefined}>{step.text}</span>
          </div>
        ))}

        {trimmedThinking.length > 0 ? (
          <div className="work-trace-step">
            <span className="work-trace-kind">think</span>
            <span style={{ whiteSpace: 'pre-wrap' }}>{trimmedThinking}</span>
          </div>
        ) : null}

        {inspectedFiles.length > 0 ? (
          <div className="stack-xs">
            <div className="text-xs muted">查看/检索文件</div>
            {inspectedFiles.map((filePath) =>
              onSelectInspectedFile !== undefined ? (
                <button
                  key={`insp-${filePath}`}
                  type="button"
                  className="btn btn-ghost btn-sm row-xs inspected-file-row"
                  style={{ justifyContent: 'flex-start' }}
                  onClick={() => onSelectInspectedFile(filePath)}
                >
                  <FileText size={14} strokeWidth={1.5} />
                  <span className="mono">{filePath}</span>
                </button>
              ) : (
                <div key={`insp-${filePath}`} className="row-xs inspected-file-row">
                  <FileText size={14} strokeWidth={1.5} />
                  <span className="mono">{filePath}</span>
                </div>
              ),
            )}
          </div>
        ) : null}

        {editedFiles.length > 0 ? (
          <div className="stack-xs">
            <div className="text-xs muted">正在修改文件</div>
            {editedFiles.map((filePath) =>
              onSelectEditedFile !== undefined ? (
                <button
                  key={`edit-${filePath}`}
                  type="button"
                  className="btn btn-ghost btn-sm row-xs inspected-file-row"
                  style={{ justifyContent: 'flex-start' }}
                  onClick={() => onSelectEditedFile(filePath)}
                >
                  <FileDiff size={14} strokeWidth={1.5} />
                  <span className="mono">{filePath}</span>
                </button>
              ) : (
                <div key={`edit-${filePath}`} className="row-xs inspected-file-row">
                  <FileDiff size={14} strokeWidth={1.5} />
                  <span className="mono">{filePath}</span>
                </div>
              ),
            )}
          </div>
        ) : null}
      </div>
    </details>
  );
}
