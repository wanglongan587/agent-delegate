/* Agent-Delegate v4 — 14px Monochrome Linear SVG Icon Library (Zero Emojis) */
(function (global) {
  'use strict';

  const SVG_ATTR = 'width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

  const PATHS = {
    workspaces: '<rect x="2" y="2.5" width="5" height="5" rx="1"/><rect x="9" y="2.5" width="5" height="5" rx="1"/><rect x="2" y="9.5" width="5" height="4" rx="1"/><rect x="9" y="9.5" width="5" height="4" rx="1"/>',
    sessions: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.2 1.3"/>',
    assets: '<path d="M8 2 2.5 5l5.5 3 5.5-3L8 2Z"/><path d="M2.5 8.2 8 11.2l5.5-3"/><path d="M2.5 11.4 8 14.4l5.5-3"/>',
    roster: '<circle cx="6" cy="5.5" r="2.3"/><path d="M2 13c0-2 1.8-3.3 4-3.3s4 1.3 4 3.3"/><circle cx="11.8" cy="6.2" r="1.7"/><path d="M11.8 9.8c1.5 0 2.7.9 2.7 2.5"/>',
    folder: '<path d="M2 4.2a1 1 0 0 1 1-1h3.2l1.3 1.5H13a1 1 0 0 1 1 1v6.6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.2Z"/>',
    folderGit: '<path d="M2 4.2a1 1 0 0 1 1-1h3.2l1.3 1.5H13a1 1 0 0 1 1 1v6.6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.2Z"/><circle cx="6.2" cy="9.5" r="1"/><circle cx="10" cy="8.2" r="1"/><path d="M7.2 9.2 9 8.5"/>',
    branch: '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5.5" r="1.5"/><path d="M4.5 5v6"/><path d="M11.5 7c0 2.5-2 3-7 3"/>',
    worktree: '<path d="M8 2.5v11"/><path d="M8 6.5 4.2 4.2"/><path d="M8 8.8 11.8 6.5"/><circle cx="4" cy="4" r="1.3"/><circle cx="12" cy="6.3" r="1.3"/><circle cx="8" cy="13.2" r="1.2"/>',
    thread: '<path d="M2.5 3.5h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.2L3 14v-2.5h-.5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z"/>',
    rfc: '<path d="M3 3h10v7.5H6.5L3 13V3Z"/><path d="M6 6h4"/><path d="M6 8.3h2.5"/>',
    shield: '<path d="M8 2 3 4v4c0 3.1 2.1 5.1 5 6 2.9-.9 5-2.9 5-6V4L8 2Z"/><path d="M6.2 8.2 7.5 9.5 10.2 6.6"/>',
    shieldAlert: '<path d="M8 2 3 4v4c0 3.1 2.1 5.1 5 6 2.9-.9 5-2.9 5-6V4L8 2Z"/><path d="M8 5.5v3"/><circle cx="8" cy="10.7" r=".5" fill="currentColor"/>',
    scenario: '<path d="M3 4.5h10"/><path d="M3 8h6.5"/><path d="M3 11.5h10"/><circle cx="11.5" cy="8" r="1.8"/>',
    diff: '<rect x="2.2" y="2.2" width="11.6" height="11.6" rx="1.4"/><path d="M8 2.2v11.6"/><path d="M4.5 6.5h1.8"/><path d="M5.4 5.6v1.8"/><path d="M9.7 9.5h1.8"/>',
    file: '<path d="M4 2.2h5.2L12.5 5.5v8.3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z"/><path d="M9 2.2v3.5h3.5"/>',
    search: '<circle cx="7.2" cy="7.2" r="4.5"/><path d="m10.7 10.7 3 3"/>',
    plus: '<path d="M8 3.2v9.6"/><path d="M3.2 8h9.6"/>',
    close: '<path d="m4 4 8 8"/><path d="m12 4-8 8"/>',
    check: '<path d="M3.2 8.4 6.5 11.5 12.8 4.8"/>',
    chevronDown: '<path d="m4.2 6.2 3.8 3.8 3.8-3.8"/>',
    chevronRight: '<path d="m6.2 4.2 3.8 3.8-3.8 3.8"/>',
    sun: '<circle cx="8" cy="8" r="2.7"/><path d="M8 2v1.3M8 12.7V14M2 8h1.3M12.7 8H14M3.8 3.8l.9.9M11.3 11.3l.9.9M12.2 3.8l-.9.9M4.7 11.3l-.9.9"/>',
    moon: '<path d="M12.8 9.8A5.2 5.2 0 0 1 6.2 3.2a5.3 5.3 0 1 0 6.6 6.6Z"/>',
    sidebar: '<rect x="2" y="2.5" width="12" height="11" rx="1.2"/><path d="M5.8 2.5v11"/>',
    panelRight: '<rect x="2" y="2.5" width="12" height="11" rx="1.2"/><path d="M10.2 2.5v11"/>',
    send: '<path d="M13.5 2.5 7 9"/><path d="m13.5 2.5-4 11-2.5-4.5-4.5-2.5 11-4Z"/>',
    stop: '<rect x="4" y="4" width="8" height="8" rx="1"/>',
    steer: '<path d="M3 11.5 8 4l5 7.5"/><path d="M8 4v9.5"/>',
    queue: '<path d="M3 4.5h10"/><path d="M3 8h7"/><path d="M3 11.5h5"/><path d="m11 10 2 1.5-2 1.5"/>',
    terminal: '<rect x="2" y="3" width="12" height="10" rx="1.2"/><path d="m4.8 6.5 2 1.5-2 1.5"/><path d="M8.5 9.5h2.7"/>',
    external: '<path d="M9.5 2.5h4v4"/><path d="M13.5 2.5 7.8 8.2"/><path d="M6.8 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V9.2"/>',
    refresh: '<path d="M13.2 7.8A5.2 5.2 0 1 1 11.7 4"/><path d="M13.2 2.8v2.7h-2.7"/>',
    fork: '<circle cx="4.5" cy="3.5" r="1.4"/><circle cx="11.5" cy="3.5" r="1.4"/><circle cx="8" cy="12.5" r="1.4"/><path d="M4.5 4.9c0 2.6 3.5 2.2 3.5 6.2"/><path d="M11.5 4.9c0 2.6-3.5 2.2-3.5 6.2"/>',
    handoff: '<path d="M2.5 8h10.5"/><path d="m9.5 4.5 3.5 3.5-3.5 3.5"/><path d="M2.5 4.5v7"/>',
    undo: '<path d="M4.2 6.5H10a3.2 3.2 0 1 1 0 6.4H7"/><path d="M6.5 4 4 6.5 6.5 9"/>',
    link: '<path d="M6.5 9.5 9.5 6.5"/><path d="M5.2 11.5a2.8 2.8 0 0 1 0-4l1.3-1.3a2.8 2.8 0 0 1 4 0"/><path d="M10.8 4.5a2.8 2.8 0 0 1 0 4l-1.3 1.3a2.8 2.8 0 0 1-4 0"/>',
    server: '<rect x="2.5" y="2.5" width="11" height="4.5" rx="1"/><rect x="2.5" y="9" width="11" height="4.5" rx="1"/><circle cx="5" cy="4.75" r=".6" fill="currentColor"/><circle cx="5" cy="11.25" r=".6" fill="currentColor"/>',
    book: '<path d="M3 3.2A1.2 1.2 0 0 1 4.2 2H13v11.5H4.2A1.2 1.2 0 0 0 3 14.7V3.2Z"/><path d="M3 12.2A1.2 1.2 0 0 1 4.2 11H13"/>',
    command: '<path d="M4.5 6.5a2 2 0 1 1 2-2v7a2 2 0 1 1-2-2h7a2 2 0 1 1-2 2v-7a2 2 0 1 1 2 2h-7Z"/>',
    director: '<path d="M2.5 5h11v8.5h-11V5Z"/><path d="M2.5 5 4 2.5h8L13.5 5"/><path d="M5.5 2.5 7 5M9.5 2.5 11 5"/>',
    comment: '<path d="M2.5 3.5h11v7.5H7.2L4 13.5V11H2.5V3.5Z"/><path d="M5.5 7.2h5"/>',
    lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
    alert: '<path d="M8 2.4 13.8 13H2.2L8 2.4Z"/><path d="M8 6.5v3"/><circle cx="8" cy="11.2" r=".5" fill="currentColor"/>',
    sparkle: '<path d="M8 2v12M2 8h12M4 4l8 8M12 4 4 12"/>',
    pause: '<rect x="4" y="3.5" width="2.5" height="9" rx=".6"/><rect x="9.5" y="3.5" width="2.5" height="9" rx=".6"/>',
    play: '<path d="M4.5 3.2 12.5 8l-8 4.8V3.2Z"/>',
    sliders: '<path d="M3 4.5h10M3 8h10M3 11.5h10"/><circle cx="6" cy="4.5" r="1.3" fill="var(--bg-canvas)"/><circle cx="10.5" cy="8" r="1.3" fill="var(--bg-canvas)"/><circle cx="5" cy="11.5" r="1.3" fill="var(--bg-canvas)"/>',
    backup: '<path d="M3.5 8a4.5 4.5 0 1 0 1.3-3.2L3 6.5"/><path d="M3 3.5v3h3"/><path d="M8 5.5V8l2 1.2"/>',
    checkCircle: '<circle cx="8" cy="8" r="5.5"/><path d="M5.6 8.2 7.2 9.8 10.6 6.2"/>',
    doc: '<path d="M3.5 2.2h6.2L12.5 5v8.8H3.5V2.2Z"/><path d="M5.8 7.5h4.4M5.8 10.2h3.2"/>',
    settings: '<circle cx="8" cy="8" r="2.2"/><path d="M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.9.9M11.2 11.2l.9.9M12.1 3.9l-.9.9M4.8 11.2l-.9.9"/>',
    arrowLeft: '<path d="M12.5 8H3.5"/><path d="M7.2 4.2 3.5 8l3.7 3.8"/>',
    editSquare: '<path d="M9.5 3H3.8a1 1 0 0 0-1 1v8.2a1 1 0 0 0 1 1h8.2a1 1 0 0 0 1-1V6.5"/><path d="M11.8 2.2 13.8 4.2 8 10H6v-2l5.8-5.8Z"/>',
    pin: '<path d="M9.8 2.8 13.2 6.2l-1.3 1.3-.8-.3-2.3 2.3.4 1.8-1.1 1.1-2.2-2.2-2.6 2.6-.7-.7 2.6-2.6-2.2-2.2 1.1-1.1 1.8.4 2.3-2.3-.3-.8 1.3-1.3Z"/>',
    more: '<circle cx="4" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="12" cy="8" r="1" fill="currentColor" stroke="none"/>'
  };

  function icon(name, cls) {
    const body = PATHS[name] || PATHS.file;
    const extra = cls ? ` class="${cls}"` : '';
    return `<svg ${SVG_ATTR}${extra}>${body}</svg>`;
  }

  function monogram(code, isOrchestrator, size) {
    const cls = [
      'monogram',
      isOrchestrator ? 'monogram--orchestrator' : 'monogram--specialist',
      size === 'sm' ? 'monogram--sm' : ''
    ].filter(Boolean).join(' ');
    return `<span class="${cls}" aria-hidden="true">${code}</span>`;
  }

  global.Icons = { icon, monogram };
})(window);
