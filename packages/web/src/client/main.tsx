import './shared/styles/layers.css';
import './shared/styles/tokens.css';
import './shared/styles/reset.css';
import './shared/styles/base.css';
import './shared/styles/ui-components-01.css';
import './shared/styles/ui-components-02.css';
import './shared/styles/ui-components-03.css';
import './shared/styles/ui-primitives-01.css';
import './shared/styles/ui-primitives-02.css';
import './shared/styles/ui-primitives-03.css';
import './shared/styles/ui-primitives-04.css';
import './shared/styles/ui-primitives-05.css';
import './shared/styles/feature-review.css';
import './shared/styles/feature-inbox-01.css';
import './shared/styles/feature-inbox-02.css';
import './shared/styles/feature-room.css';
import './shared/styles/feature-roster-assets-01.css';
import './shared/styles/feature-roster-assets-02.css';
import './shared/styles/feature-workbench-01.css';
import './shared/styles/feature-workbench-02.css';
import './shared/styles/feature-workbench-03.css';
import './shared/styles/feature-workbench-04.css';
import './shared/styles/feature-workbench-05.css';
import './shared/styles/feature-workbench-06.css';
import './shared/styles/feature-workbench-07.css';
import './shared/styles/feature-workbench-08.css';
import './shared/styles/feature-workbench-09.css';
import './shared/styles/feature-workbench-10.css';
import './shared/styles/feature-workbench-11.css';
import './shared/styles/feature-shell-01.css';
import './shared/styles/feature-shell-02.css';
import './shared/styles/feature-shell-03.css';
import './shared/styles/feature-inbox-layout-01.css';
import './shared/styles/feature-inbox-layout-02.css';
import './shared/styles/feature-inbox-detail-01.css';
import './shared/styles/feature-inbox-detail-02.css';
import './shared/styles/feature-thread-output-01.css';
import './shared/styles/feature-thread-output-02.css';
import './shared/styles/feature-thread-output-03.css';
import './shared/styles/feature-thread-output-04.css';
import './shared/styles/feature-thread-output-05.css';
import './shared/styles/feature-thread-output-06.css';
import './shared/styles/feature-surfaces-01.css';
import './shared/styles/feature-surfaces-02.css';
import './shared/styles/feature-surfaces-03.css';
import './shared/styles/feature-surfaces-04.css';
import './shared/styles/feature-surfaces-05.css';
import './shared/styles/feature-shell-nav.css';
import './shared/styles/feature-thread-cards.css';
import './shared/styles/feature-composer-01.css';
import './shared/styles/feature-composer-02.css';
import './shared/styles/feature-composer-03.css';
import './shared/styles/feature-workbench-evidence.css';
import './shared/styles/feature-shell-overlays.css';
import './shared/styles/feature-routing-01.css';
import './shared/styles/feature-routing-02.css';
import './shared/styles/feature-delegation-flow-01.css';
import './shared/styles/feature-delegation-flow-02.css';
import './shared/styles/feature-delegation-flow-03.css';
import './shared/styles/utilities.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App.js';

const rootEl = document.getElementById('root');
if (rootEl !== null) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
