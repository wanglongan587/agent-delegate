import { WorkspaceLessonsService } from '../application/workspaces/workspace-lessons-service.js';
import type { ConfigureM5ServerContext } from './runtime-types.js';

export function wireWorkspaceLessons(ctx: ConfigureM5ServerContext): {
  readonly service: WorkspaceLessonsService;
  readonly dispose: () => void;
} {
  const service = new WorkspaceLessonsService({
    workspacesRepo: ctx.store.repos.workspaces,
    workspaceLessonsRepo: ctx.store.repos.workspaceLessons,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    eventBus: ctx.eventBus,
    isStoreOpen: () => ctx.store.isOpen,
  });
  return {
    service,
    dispose: () => service.dispose(),
  };
}
