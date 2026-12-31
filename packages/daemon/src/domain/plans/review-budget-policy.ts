export const REVIEW_EVIDENCE_TOTAL_BUDGET_CHARS = 36_000;
export const REVIEW_TEST_LOG_MAX_CHARS = 4_500;
const REVIEW_FOLLOWUP_WINDOW_LINES = 200;

export type ReviewEvidencePriority =
  'changed_source' | 'changed_test' | 'imported_source' | 'historical_diff';

const TEST_FILE_PATH_RE =
  /(?:^|[\\/])(?:__tests__|tests?)[\\/]|(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.(?:go|py))$/i;

const PRIORITY_WEIGHTS: Readonly<Record<ReviewEvidencePriority, number>> = {
  changed_source: 4,
  changed_test: 3,
  imported_source: 2,
  historical_diff: 1,
};

export interface BoundedFileSnapshot {
  readonly path: string;
  readonly content: string;
  readonly shownStartLine: number;
  readonly shownEndLine: number;
  readonly totalLines: number;
  readonly totalBytes: number;
  readonly truncated: boolean;
}

export function classifyReviewFilePriority(
  filePath: string,
  category: 'changed' | 'imported' | 'historical',
): ReviewEvidencePriority {
  if (category === 'historical') {
    return 'historical_diff';
  }
  if (category === 'imported') {
    return 'imported_source';
  }
  return TEST_FILE_PATH_RE.test(filePath) ? 'changed_test' : 'changed_source';
}

export function reviewPriorityWeight(priority: ReviewEvidencePriority): number {
  return PRIORITY_WEIGHTS[priority];
}

export function allocateDynamicInlineBudget(
  remainingTotalChars: number,
  itemWeight: number,
  totalRemainingWeight: number,
): number {
  if (remainingTotalChars <= 0 || itemWeight <= 0 || totalRemainingWeight <= 0) {
    return 0;
  }
  const share = Math.floor((remainingTotalChars * itemWeight) / totalRemainingWeight);
  return Math.max(0, Math.min(remainingTotalChars, share));
}

export function splitNormalizedLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

export function sliceBoundedFileSnapshot(
  filePath: string,
  redactedUtf8: string,
  totalBytes: number,
  maxChars: number,
): BoundedFileSnapshot {
  const lines = splitNormalizedLines(redactedUtf8);
  const totalLines = lines.length;
  if (totalLines === 0) {
    return {
      path: filePath,
      content: '',
      shownStartLine: 1,
      shownEndLine: 0,
      totalLines: 0,
      totalBytes,
      truncated: false,
    };
  }
  if (maxChars <= 0) {
    return {
      path: filePath,
      content: '',
      shownStartLine: 1,
      shownEndLine: 0,
      totalLines,
      totalBytes,
      truncated: true,
    };
  }

  const out: string[] = [];
  let usedChars = 0;
  for (let i = 0; i < totalLines; i += 1) {
    const formatted = `${i + 1}| ${lines[i]!}`;
    const addedLen = (out.length > 0 ? 1 : 0) + formatted.length;
    if (usedChars + addedLen > maxChars) {
      if (out.length === 0) {
        return {
          path: filePath,
          content: formatted.slice(0, maxChars),
          shownStartLine: 1,
          shownEndLine: 1,
          totalLines,
          totalBytes,
          truncated: true,
        };
      }
      return {
        path: filePath,
        content: out.join('\n'),
        shownStartLine: 1,
        shownEndLine: out.length,
        totalLines,
        totalBytes,
        truncated: true,
      };
    }
    out.push(formatted);
    usedChars += addedLen;
  }

  return {
    path: filePath,
    content: out.join('\n'),
    shownStartLine: 1,
    shownEndLine: totalLines,
    totalLines,
    totalBytes,
    truncated: false,
  };
}

export function formatTruncationNotice(
  snapshot: BoundedFileSnapshot,
  hasReadReviewFileTool: boolean,
): string {
  if (!snapshot.truncated) {
    return `（完整文件快照，第 1–${snapshot.totalLines} 行，共 ${snapshot.totalLines} 行 / ${snapshot.totalBytes} 字节）`;
  }
  const nextStart = Math.min(snapshot.shownEndLine + 1, Math.max(1, snapshot.totalLines));
  const nextEnd = Math.min(snapshot.totalLines, nextStart + REVIEW_FOLLOWUP_WINDOW_LINES - 1);
  const head = `（已截断：仅展示第 ${snapshot.shownStartLine}–${snapshot.shownEndLine} 行，共 ${snapshot.totalLines} 行 / ${snapshot.totalBytes} 字节，后续第 ${nextStart}–${snapshot.totalLines} 行未内联）`;
  if (hasReadReviewFileTool) {
    return `${head}；可调用 read_review_file({ path: ${JSON.stringify(snapshot.path)}, startLine: ${nextStart}, endLine: ${nextEnd} }) 按行补读剩余内容。`;
  }
  return `${head}；当前会话未挂载 read_review_file，缺少未展示行时请返回 REVIEW: PENDING。`;
}
