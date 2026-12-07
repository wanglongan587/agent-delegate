import type {
  NativeAgentSource,
  NativeSessionBranch,
  NativeSessionEndReason,
  NativeSessionScanDiagnostic,
  NativeSessionStorageKind,
  NormalizedSessionNode,
} from '@agent-delegate/shared';

export interface ParsedSessionMetadata {
  readonly source: NativeAgentSource;
  readonly nativeSessionId: string;
  readonly title: string;
  readonly cwd: string | null;
  readonly projectName: string | null;
  readonly branch: string | null;
  readonly model: string | null;
  readonly turnCount: number;
  readonly endReason: NativeSessionEndReason;
  readonly supportsNativeResume: boolean;
  readonly resumeDisabledReason: string | null;
  readonly storageKind: NativeSessionStorageKind;
  readonly resumeCommandHint: string | null;
  readonly hasEncryptedReasoning: boolean;
  readonly compactionFilteredCount: number;
  readonly hasBranching: boolean;
  readonly filePath: string;
  readonly fileMtimeMs: number;
  readonly sizeBytes: number;
  readonly headerTimestamp: string | null;
  readonly transcriptExcerpt?: string;
}

export interface ParsedSessionTranscript {
  readonly metadata: ParsedSessionMetadata;
  readonly branches: NativeSessionBranch[];
  readonly activeBranchId: string;
  readonly nodesByBranch: ReadonlyMap<string, NormalizedSessionNode[]>;
  readonly redactedZdrCount: number;
  readonly compactionFilteredCount: number;
  readonly warnings: string[];
  readonly transcriptExcerpt: string;
}

export interface DiscoveredSessionSource {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly nativeSessionIdHint?: string;
  readonly metaHint?: Partial<ParsedSessionMetadata>;
  readonly rootDir: string;
}

export interface ParserDiscoveryContext {
  readonly env: NodeJS.ProcessEnv;
  readonly userHomeDir: string;
  readonly platform: NodeJS.Platform;
  readonly includeDefaultWindowsRoots: boolean;
  readonly extraRoots: readonly string[];
}

export interface ParserDiscoveryResult {
  readonly items: DiscoveredSessionSource[];
  readonly diagnostics: NativeSessionScanDiagnostic[];
  readonly accessibleRoots: string[];
  readonly inaccessibleRoots: string[];
}

export interface NativeSessionParser {
  readonly source: NativeAgentSource;
  discover(ctx: ParserDiscoveryContext): ParserDiscoveryResult;
  parseMetadata(
    item: DiscoveredSessionSource,
    ctx: ParserDiscoveryContext,
  ): Promise<{
    readonly metadata: ParsedSessionMetadata | null;
    readonly warnings: string[];
    readonly diagnostics: NativeSessionScanDiagnostic[];
  }>;
  parseTranscript(
    filePath: string,
    options?: {
      readonly nativeSessionId?: string;
      readonly branchId?: string;
      readonly ctx?: ParserDiscoveryContext;
      readonly signal?: AbortSignal;
    },
  ): Promise<ParsedSessionTranscript | null>;
}
