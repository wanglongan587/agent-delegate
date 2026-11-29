import type { ReactElement } from 'react';
import { useAppStore } from './stores/app-store.js';

export function App(): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const wsStatus = useAppStore((s) => s.wsStatus);

  return (
    <div className="app-shell">
      <aside className="left-sidebar">
        <div className="sidebar-top">
          <span className="sidebar-brand">Agent Delegate</span>
        </div>
        <div className="sidebar-scroll">
          <div className="sidebar-section">
            <span className="badge">{authStatus}</span>
            <span className="badge">{wsStatus}</span>
          </div>
        </div>
      </aside>
      <main className="center-stream">
        <header className="stream-header">
          <div className="stream-header-title">Workbench</div>
        </header>
        <div className="message-list" />
      </main>
      <section className="right-workbench">
        <div className="tab-bar">
          <button type="button" className="tab-btn active">
            Plan DAG
          </button>
        </div>
      </section>
    </div>
  );
}

export default App;
