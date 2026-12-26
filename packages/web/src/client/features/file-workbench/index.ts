export {
  EvidenceArtifactsTab,
  EvidencePlanTab,
  EvidenceTerminalTab,
  type EvidenceTabId,
} from './components/EvidenceTabsBody.js';
export {
  FileExplorerSidebar,
  type FileExplorerSidebarProps,
} from './components/FileExplorerSidebar.js';
export {
  FileWorkbenchViewer,
  type FileWorkbenchViewerProps,
} from './components/FileWorkbenchViewer.js';
export { QuickFilePickerPopover } from './components/QuickFilePickerPopover.js';
export { SnapshotRestoreDialog } from './components/SnapshotRestoreDialog.js';
export { WorktreeActionDialog } from './components/WorktreeActionDialog.js';
export {
  EMPTY_CHANNEL_WORKBENCH,
  createWorkbenchStore,
  defaultContentModeForPath,
  makeFileTabId,
  useWorkbenchStore,
  type AllChangesWorkbenchTab,
  type ChannelWorkbenchState,
  type FileTabIdentityScope,
  type FileTabMode,
  type FileWorkbenchTab,
  type OpenFileTabRequest,
  type WorkbenchStore,
  type WorkbenchStoreActions,
  type WorkbenchStoreSnapshot,
  type WorkbenchTab,
} from './model.js';
