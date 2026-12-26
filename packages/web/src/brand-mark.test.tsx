import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Channel, Workspace } from '@agent-delegate/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { FirstRunView } from './client/components/firstrun/FirstRunView.js';
import { LeftSidebar } from './client/components/layout/LeftSidebar.js';
import { EmptyThreadStarter } from './client/components/stream/EmptyThreadStarter.js';
import { BrandMark } from './client/shared/ui/BrandMark.js';

describe('Delegate Seal BrandMark', () => {
  it('renders the canonical two-piece arrow-A seal with no text, amber, or reserved signal colors', () => {
    const html = renderToStaticMarkup(<BrandMark size={32} />);
    assert.match(html, /data-brand-mark="canonical"/);
    assert.match(html, /aria-hidden="true"/);
    assert.match(html, /translate\(2 2\) scale\(0\.875\)/);
    assert.match(html, /var\(--brand-ink, #1B2029\)/);
    assert.match(html, /var\(--brand-rim, #68717F\)/);
    assert.match(html, /var\(--brand-paper, #F9FAFB\)/);
    assert.doesNotMatch(html, />AD</);
    assert.doesNotMatch(html, /F0A34B|9A4A06|2F6BFF|2563EB/i);
  });

  it('uses a distinct solid chevron optical master at <=24px', () => {
    const micro = renderToStaticMarkup(<BrandMark size={16} />);
    const canonical = renderToStaticMarkup(<BrandMark size={32} />);
    assert.match(micro, /data-brand-mark="micro"/);
    assert.match(micro, /M5\.2 23\.2 14\.9 7\.6/);
    assert.doesNotMatch(micro, /M5 23 14 8h4/);
    assert.notEqual(micro, canonical);
  });

  it('renders shared BrandMark across LeftSidebar, EmptyThreadStarter, and FirstRunView with no legacy AD mark', () => {
    const ws: Workspace = {
      id: 'ws_brand',
      name: 'BrandWorkspace',
      kind: 'git',
      repoPath: '/repo/brand',
      defaultBranch: 'main',
      defaultTrustMode: 'sandbox_smart',
      worktreeInitHook: null,
      worktreeInclude: [],
      memoryPath: null,
      linkedRepoDocPaths: [],
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    };
    const ch: Channel = {
      id: 'ch_brand',
      workspaceId: 'ws_brand',
      type: 'planner',
      title: '新对话',
      isolationMode: 'local',
      pinned: false,
      plannerAgentId: null,
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      activePlanId: null,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    };

    const surfaces = [
      { name: 'LeftSidebar', html: renderToStaticMarkup(<LeftSidebar />) },
      {
        name: 'EmptyThreadStarter',
        html: renderToStaticMarkup(
          <EmptyThreadStarter
            workspace={ws}
            channel={ch}
            creatingChannel={false}
            onOpenWorkspaceImport={() => {}}
            onOpenEnginesSettings={() => {}}
            onQuickCreateChannel={() => {}}
            onSelectStarterPrompt={() => {}}
          />,
        ),
      },
      { name: 'FirstRunView', html: renderToStaticMarkup(<FirstRunView />) },
    ];

    for (const surface of surfaces) {
      assert.match(surface.html, /data-brand-mark=/, `${surface.name} must render BrandMark`);
      assert.doesNotMatch(
        surface.html,
        /brand-square|>\s*AD\s*</,
        `${surface.name} must not render legacy AD mark`,
      );
    }
  });
});
