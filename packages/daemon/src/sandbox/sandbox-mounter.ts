import { SessionOverlay } from '../overlay/session-overlay.js';
import type {
  AllowPathsVerificationResult,
  CaptureBaselineOptions,
  MountedSandbox,
  SandboxMounterOptions,
  SandboxMountSpec,
  VerifyAllowPathsOptions,
  WorkspaceBaseline,
} from './types.js';

/**
 * Compatibility shim wrapping `SessionOverlay` with `defaultRootKind: 'sandboxes'`
 * (`<stateDir>/sandboxes/<sessionId>/`, mode `0700`) so Wave 1/2 E2E checks remain green
 * while populating `<sandboxDir>/claude-config/` (`CLAUDE_CONFIG_DIR`) for `claude-code` runs.
 */
export class SandboxMounter {
  private readonly overlay: SessionOverlay;

  constructor(options: SandboxMounterOptions) {
    this.overlay = new SessionOverlay({
      ...options,
      defaultRootKind: options.defaultRootKind ?? 'sandboxes',
    });
  }

  mountSession(spec: SandboxMountSpec): Promise<MountedSandbox> {
    return this.overlay.mountOverlay({
      ...spec,
      rootKind: spec.rootKind ?? 'sandboxes',
    });
  }

  disposeSandbox(sessionId: string): Promise<boolean> {
    return this.overlay.disposeOverlay(sessionId, 'sandboxes');
  }

  captureWorkspaceBaseline(
    cwd: string | null | undefined,
    opts?: CaptureBaselineOptions,
  ): Promise<WorkspaceBaseline> {
    return this.overlay.captureWorkspaceBaseline(cwd, opts);
  }

  verifyAllowPaths(
    cwd: string | null | undefined,
    baseline: WorkspaceBaseline,
    allowPaths: readonly string[],
    opts?: VerifyAllowPathsOptions,
  ): Promise<AllowPathsVerificationResult> {
    return this.overlay.verifyAllowPaths(cwd, baseline, allowPaths, opts);
  }
}
