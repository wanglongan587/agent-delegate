import type {
  AdapterId,
  ModelProbeEngineEntry,
  UpdateChannelRequest,
} from '@agent-delegate/contracts';
import { CircleAlert } from 'lucide-react';
import type { ReactElement } from 'react';
import {
  adapterDisplayName,
  defaultModelForEngine,
  engineAvailabilityDetail,
} from '../../shared/lib/engine-availability.js';
import type { SettingsSection } from '../../shared/state/types.js';
import { Button } from '../../shared/ui/index.js';
import type { PostStopFeedback } from './composer-stop-and-images.js';

interface ComposerBannerVisibilityArgs {
  readonly composerError: string | null;
  readonly imageErrors: readonly string[];
  readonly steerGuidanceError: string | null;
  readonly composerNotice: string | null;
  readonly postStopFeedback: PostStopFeedback | null;
  readonly engineUnavailable: boolean;
  readonly activeEngineProbe: ModelProbeEngineEntry | undefined;
  readonly allEnginesUnavailable: boolean;
}

export function hasComposerBannerContent({
  composerError,
  imageErrors,
  steerGuidanceError,
  composerNotice,
  postStopFeedback,
  engineUnavailable,
  activeEngineProbe,
  allEnginesUnavailable,
}: ComposerBannerVisibilityArgs): boolean {
  return (
    composerError !== null ||
    imageErrors.length > 0 ||
    steerGuidanceError !== null ||
    composerNotice !== null ||
    postStopFeedback !== null ||
    (engineUnavailable && (activeEngineProbe !== undefined || allEnginesUnavailable))
  );
}

interface ComposerBannerStackProps extends ComposerBannerVisibilityArgs {
  readonly recoveryEngine: ModelProbeEngineEntry | null;
  readonly configurationSaving: boolean;
  readonly onDismissPostStopFeedback: () => void;
  readonly onUpdateConfiguration: (patch: UpdateChannelRequest) => Promise<boolean>;
  readonly onOpenSettings: (
    section: SettingsSection,
    options?: { readonly adapterId?: AdapterId },
  ) => void;
}

export function ComposerBannerStack({
  composerError,
  imageErrors,
  steerGuidanceError,
  composerNotice,
  postStopFeedback,
  engineUnavailable,
  activeEngineProbe,
  allEnginesUnavailable,
  recoveryEngine,
  configurationSaving,
  onDismissPostStopFeedback,
  onUpdateConfiguration,
  onOpenSettings,
}: ComposerBannerStackProps): ReactElement | null {
  if (
    !hasComposerBannerContent({
      composerError,
      imageErrors,
      steerGuidanceError,
      composerNotice,
      postStopFeedback,
      engineUnavailable,
      activeEngineProbe,
      allEnginesUnavailable,
    })
  ) {
    return null;
  }

  return (
    <div className="composer-banner-stack">
      {composerError !== null ? (
        <div role="alert" className="form-error">
          {composerError}
        </div>
      ) : null}

      {imageErrors.length > 0 ? (
        <div role="alert" className="form-error composer-image-errors">
          {imageErrors.map((errMsg) => (
            <div key={errMsg}>{errMsg}</div>
          ))}
        </div>
      ) : null}

      {steerGuidanceError !== null ? (
        <div role="alert" className="form-error">
          {steerGuidanceError}
        </div>
      ) : null}

      {composerNotice !== null ? (
        <div role="status" className="composer-notice-bar">
          {composerNotice}
        </div>
      ) : null}

      {postStopFeedback !== null ? (
        <div role="status" className="composer-notice-bar composer-stop-feedback">
          <div className="composer-stop-feedback__copy">
            <strong>已停止当前运行 · {postStopFeedback.queueSummary}</strong>
            <span>{postStopFeedback.progressSummary}</span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            aria-label="关闭停止回执"
            onClick={onDismissPostStopFeedback}
          >
            知道了
          </Button>
        </div>
      ) : null}

      {engineUnavailable && activeEngineProbe !== undefined ? (
        <section className="engine-recovery-banner" aria-label="执行引擎恢复" role="alert">
          <CircleAlert size={18} strokeWidth={1.5} className="shrink-0" />
          <div className="engine-recovery-copy">
            <strong>{adapterDisplayName(activeEngineProbe.adapterId)} 当前无法执行任务</strong>
            <span>{engineAvailabilityDetail(activeEngineProbe)}。草稿已保留，不会重复发送。</span>
          </div>
          <div className="row-xs shrink-0">
            {recoveryEngine !== null ? (
              <Button
                size="sm"
                variant="primary"
                loading={configurationSaving}
                onClick={() => {
                  void onUpdateConfiguration({
                    sessionAdapterOverride: recoveryEngine.adapterId,
                    sessionModelOverride: defaultModelForEngine(recoveryEngine),
                    sessionEffortOverride: recoveryEngine.defaultEffort,
                  });
                }}
              >
                切换到 {adapterDisplayName(recoveryEngine.adapterId)}
              </Button>
            ) : null}
            <Button
              id="btn-composer-open-engines"
              size="sm"
              variant={recoveryEngine !== null ? 'ghost' : 'default'}
              onClick={() =>
                onOpenSettings('engines', { adapterId: activeEngineProbe.adapterId })
              }
            >
              检查引擎
            </Button>
          </div>
        </section>
      ) : engineUnavailable && allEnginesUnavailable ? (
        <section className="engine-recovery-banner" aria-label="执行引擎恢复" role="alert">
          <CircleAlert size={18} strokeWidth={1.5} className="shrink-0" />
          <div className="engine-recovery-copy">
            <strong>当前没有可用的执行引擎</strong>
            <span>所有本地 CLI 引擎均未就绪。草稿已保留，请检查引擎安装与登录状态。</span>
          </div>
          <div className="row-xs shrink-0">
            <Button
              id="btn-composer-open-engines"
              size="sm"
              variant="default"
              onClick={() => onOpenSettings('engines')}
            >
              检查引擎
            </Button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
