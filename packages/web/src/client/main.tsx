import './styles/workbench.css';
import './styles/primitives.css';
import './styles/presence-shell.css';
import './styles/presence-inbox-layout.css';
import './styles/presence-inbox-detail.css';
import './styles/presence-output.css';
import './styles/presence-surfaces.css';
import './styles/presence-settings.css';
import './styles/fix-navigation.css';
import './styles/fix-thread.css';
import './styles/fix-composer.css';
import './styles/fix-evidence.css';
import './styles/fix-overlays.css';
import './styles/routing.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';

const rootEl = document.getElementById('root');
if (rootEl !== null) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
