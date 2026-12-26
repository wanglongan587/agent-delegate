import type { Channel, Workspace } from '@agent-delegate/contracts';
import type { ReactElement } from 'react';
import type { WorkspaceVocab } from '../../../shared/lib/vocab.js';
import {
  HeaderAttendPill,
  HeaderReturnOriginButton,
  HeaderSearchCompactButton,
} from '../../../shared/ui/StageHeaderChrome.js';
import { EmptyThreadStarter } from './EmptyThreadStarter.js';
import { CenterSidebarToggleButton } from './stream-helpers.js';

interface StreamEmptyWorkspaceProps {
  readonly className?: string;
  readonly centerPaneInert: boolean;
  readonly stageHeaderActive: boolean;
  readonly workspacesCount: number;
  readonly initialDataLoaded: boolean;
  readonly channelWorkspace: Workspace | null;
  readonly vocab: WorkspaceVocab;
  readonly creatingStarterChannel: boolean;
  readonly onOpenWorkspaceImport: () => void;
  readonly onOpenEnginesSettings: () => void;
  readonly onQuickCreateChannel: (type: Channel['type'], iso?: 'local' | 'worktree') => void;
  readonly onSelectStarterPrompt: (prompt: string) => void;
}

export function StreamEmptyWorkspace(props: StreamEmptyWorkspaceProps): ReactElement {
  const {
    className,
    centerPaneInert,
    stageHeaderActive,
    workspacesCount,
    initialDataLoaded,
    channelWorkspace,
    vocab,
    creatingStarterChannel,
    onOpenWorkspaceImport,
    onOpenEnginesSettings,
    onQuickCreateChannel,
    onSelectStarterPrompt,
  } = props;

  return (
    <main
      id="center-pane"
      className={className ? `center-pane center-stream ${className}` : 'center-pane center-stream'}
      aria-hidden={centerPaneInert ? 'true' : undefined}
      inert={centerPaneInert ? true : undefined}
    >
      <header id="center-header" className="center-header" aria-label="频道页头">
        <div className="center-header-title">
          <CenterSidebarToggleButton id={stageHeaderActive ? undefined : 'btn-toggle-sidebar'} />
          <HeaderSearchCompactButton />
          <HeaderAttendPill />
          <HeaderReturnOriginButton />
          <div
            id={stageHeaderActive ? undefined : 'topbar-breadcrumb'}
            className="center-header-context"
          >
            {channelWorkspace !== null ? (
              <span
                className="center-header-repo mono"
                title={`${channelWorkspace.name} / ${vocab.envMeta}`}
              >
                {channelWorkspace.name} / {vocab.envMeta}
              </span>
            ) : null}
            <h1>
              {workspacesCount === 0
                ? initialDataLoaded
                  ? '工作台准备就绪'
                  : '正在加载工作空间…'
                : (channelWorkspace?.name ?? '选择或新建对话')}
            </h1>
          </div>
        </div>
      </header>
      <div id="center-stream" className="stream-scroll scroller">
        <div className="stream-inner">
          {workspacesCount === 0 && !initialDataLoaded ? (
            <div className="muted text-sm" style={{ padding: '32px 8px', textAlign: 'center' }}>
              正在加载工作空间，请稍候…
            </div>
          ) : (
            <EmptyThreadStarter
              workspace={channelWorkspace}
              channel={null}
              creatingChannel={creatingStarterChannel}
              onOpenWorkspaceImport={onOpenWorkspaceImport}
              onOpenEnginesSettings={onOpenEnginesSettings}
              onQuickCreateChannel={onQuickCreateChannel}
              onSelectStarterPrompt={onSelectStarterPrompt}
            />
          )}
        </div>
      </div>
    </main>
  );
}
