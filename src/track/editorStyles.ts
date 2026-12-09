// Scoped CSS for the track editor overlay (injected once). Prefix: .tp- ("track planner").
export const EDITOR_CSS = /* css */ `
.tp-root {
  --tp-bg: rgba(9, 12, 10, 0.86);
  --tp-panel: rgba(20, 25, 22, 0.94);
  --tp-panel-2: rgba(30, 37, 33, 0.96);
  --tp-line: rgba(255, 255, 255, 0.08);
  --tp-line-2: rgba(255, 255, 255, 0.14);
  --tp-text: #e8eee9;
  --tp-muted: #95a39a;
  --tp-faint: #66736b;
  --tp-accent: #ffc53d;
  --tp-accent-ink: #231a02;
  --tp-good: #79d68e;
  --tp-warn: #ffb02e;
  --tp-bad: #ff6b5e;
  --tp-sel: #7cc7ff;
  position: absolute; inset: 0; z-index: 40;
  display: grid;
  grid-template-columns: 236px minmax(0, 1fr) 300px;
  grid-template-rows: 56px minmax(0, 1fr);
  grid-template-areas: "head head head" "left map right";
  background: radial-gradient(120% 120% at 50% 40%, rgba(12, 18, 14, 0.78) 0%, var(--tp-bg) 70%);
  backdrop-filter: blur(5px) saturate(0.7);
  -webkit-backdrop-filter: blur(5px) saturate(0.7);
  color: var(--tp-text);
  font: 13px/1.35 ui-sans-serif, -apple-system, "SF Pro Text", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  user-select: none; -webkit-user-select: none;
  opacity: 0; transition: opacity 140ms ease-out;
  pointer-events: auto;
}
.tp-root.tp-open { opacity: 1; }
.tp-root * { box-sizing: border-box; }
.tp-root button { font: inherit; color: inherit; }
.tp-root input, .tp-root textarea { font: inherit; color: inherit; user-select: text; -webkit-user-select: text; }

/* header */
.tp-head {
  grid-area: head; display: flex; align-items: center; gap: 14px; padding: 0 14px 0 16px;
  border-bottom: 1px solid var(--tp-line); background: linear-gradient(180deg, rgba(26,32,28,0.9), rgba(16,20,18,0.9));
}
.tp-brand { display: flex; align-items: center; gap: 9px; font-weight: 700; letter-spacing: 0.14em; font-size: 11px; color: var(--tp-muted); text-transform: uppercase; white-space: nowrap; }
.tp-brand svg { color: var(--tp-accent); }
.tp-name {
  flex: 0 1 300px; min-width: 120px; background: transparent; border: 1px solid transparent; border-radius: 7px;
  padding: 5px 8px; font-size: 17px !important; font-weight: 650; letter-spacing: -0.01em; outline: none;
}
.tp-name:hover { border-color: var(--tp-line-2); }
.tp-name:focus { border-color: var(--tp-sel); background: rgba(0,0,0,0.25); }
/* chips that do not fit wrap onto a hidden second row instead of being cut in half */
.tp-chips { display: flex; flex-wrap: wrap; gap: 6px; flex: 1 1 auto; min-width: 0; height: 22px; overflow: hidden; }
.tp-chip {
  display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 9px; border-radius: 11px;
  font-size: 11.5px; font-weight: 600; white-space: nowrap; background: rgba(255,255,255,0.06); color: var(--tp-muted);
}
.tp-chip.good { background: rgba(121,214,142,0.12); color: var(--tp-good); }
.tp-chip.warn { background: rgba(255,176,46,0.13); color: var(--tp-warn); }
.tp-chip.bad { background: rgba(255,107,94,0.14); color: var(--tp-bad); }
.tp-chip.active { background: var(--tp-good); color: #0b1f10; }
.tp-dot { width: 6px; height: 6px; border-radius: 3px; background: currentColor; }

.tp-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 11px;
  border-radius: 8px; border: 1px solid var(--tp-line-2); background: rgba(255,255,255,0.04); cursor: pointer;
  font-weight: 600; font-size: 12.5px; white-space: nowrap; transition: background 100ms, border-color 100ms, transform 60ms;
}
.tp-btn:hover { background: rgba(255,255,255,0.1); border-color: rgba(255,255,255,0.22); }
.tp-btn:active { transform: translateY(1px); }
.tp-btn:disabled { opacity: 0.38; cursor: default; pointer-events: none; }
.tp-btn.primary { background: var(--tp-accent); color: var(--tp-accent-ink); border-color: transparent; box-shadow: 0 2px 14px rgba(255,197,61,0.25); }
.tp-btn.primary:hover { background: #ffd366; }
.tp-btn.danger:hover { background: rgba(255,107,94,0.18); border-color: rgba(255,107,94,0.5); color: #ffd0cb; }
.tp-btn.ghost { border-color: transparent; background: transparent; }
.tp-btn.ghost:hover { background: rgba(255,255,255,0.08); }
.tp-btn.sm { height: 26px; padding: 0 8px; font-size: 12px; border-radius: 7px; }
.tp-btn.icon { width: 30px; padding: 0; }
.tp-btn.sm.icon { width: 26px; }
.tp-kbd { font: 600 10px ui-monospace, "SF Mono", Menlo, monospace; padding: 1px 4px; border-radius: 4px; background: rgba(255,255,255,0.1); color: var(--tp-muted); }
.tp-btn.primary .tp-kbd { background: rgba(0,0,0,0.12); color: rgba(35,26,2,0.7); }

/* side panels */
.tp-left, .tp-right { min-height: 0; display: flex; flex-direction: column; background: var(--tp-panel); }
.tp-left { grid-area: left; border-right: 1px solid var(--tp-line); }
.tp-right { grid-area: right; border-left: 1px solid var(--tp-line); }
.tp-sec-h {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 14px 8px;
  font-size: 10.5px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--tp-muted);
}
.tp-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0 8px 8px; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,0.15) transparent; }
.tp-foot { border-top: 1px solid var(--tp-line); padding: 10px 10px 12px; display: flex; flex-wrap: wrap; gap: 6px; }
.tp-foot .tp-btn { flex: 1 1 auto; }

/* track list */
.tp-track {
  position: relative; padding: 9px 10px 9px 13px; border-radius: 9px; cursor: pointer; margin-bottom: 3px;
  border: 1px solid transparent; transition: background 90ms;
}
.tp-track:hover { background: rgba(255,255,255,0.05); }
.tp-track.sel { background: rgba(124,199,255,0.1); border-color: rgba(124,199,255,0.28); }
.tp-track.sel::before { content: ""; position: absolute; left: 4px; top: 10px; bottom: 10px; width: 3px; border-radius: 2px; background: var(--tp-sel); }
.tp-track-name { font-weight: 650; font-size: 13.5px; display: flex; align-items: center; gap: 6px; }
.tp-track-name span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tp-track-sub { color: var(--tp-muted); font-size: 11.5px; margin-top: 3px; font-variant-numeric: tabular-nums; display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.tp-track-sub span:first-child { margin-right: auto; }
.tp-tag { font-size: 9.5px; font-weight: 800; letter-spacing: 0.08em; padding: 1px 5px; border-radius: 4px; flex: none; }
.tp-tag.live { background: var(--tp-good); color: #0b1f10; }
.tp-tag.builtin { border: 1px solid var(--tp-line-2); color: var(--tp-faint); }

/* map */
.tp-map { grid-area: map; position: relative; min-width: 0; min-height: 0; overflow: hidden; }
.tp-map canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
.tp-toolbar {
  position: absolute; left: 12px; top: 12px; display: flex; gap: 4px; padding: 4px; border-radius: 11px;
  background: rgba(16,20,18,0.9); border: 1px solid var(--tp-line-2); box-shadow: 0 6px 24px rgba(0,0,0,0.35);
}
.tp-toolbar .tp-sep { width: 1px; margin: 4px 3px; background: var(--tp-line-2); }
.tp-toolbar .tp-btn { border-color: transparent; background: transparent; height: 30px; }
.tp-toolbar .tp-btn:hover { background: rgba(255,255,255,0.09); }
.tp-toolbar .tp-btn.on { background: rgba(124,199,255,0.18); color: #d4ecff; }
.tp-toolbar .tp-btn.on.add { background: rgba(255,197,61,0.2); color: #ffe39a; }
.tp-hint {
  position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); max-width: calc(100% - 40px);
  padding: 7px 13px; border-radius: 9px; background: rgba(12,15,13,0.88); border: 1px solid var(--tp-line-2);
  color: #d5ddd7; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none;
}
.tp-hint b { color: var(--tp-accent); font-weight: 650; }
.tp-legend {
  display: grid; grid-template-columns: auto 1fr auto 1fr; gap: 5px 7px; align-items: center;
  padding: 2px 14px 12px; font-size: 11px; color: var(--tp-muted);
}
.tp-sw { width: 14px; height: 9px; border-radius: 2px; }
.tp-zoom { position: absolute; right: 12px; top: 12px; font: 600 11px ui-monospace, Menlo, monospace; color: var(--tp-muted); background: rgba(12,15,13,0.8); padding: 4px 7px; border-radius: 6px; pointer-events: none; }
.tp-tip {
  position: absolute; pointer-events: none; padding: 5px 9px; border-radius: 7px; background: rgba(250,250,245,0.96); color: #121614;
  font-size: 12px; font-weight: 600; white-space: nowrap; box-shadow: 0 4px 16px rgba(0,0,0,0.35); transform: translate(14px, 14px); display: none;
}
.tp-tip small { font-weight: 500; color: #56605a; margin-left: 4px; }
.tp-tip.flip { transform: translate(calc(-100% - 12px), 14px); }
.tp-toast {
  position: absolute; left: 50%; bottom: 58px; transform: translate(-50%, 8px); max-width: calc(100% - 40px); opacity: 0; padding: 7px 14px; border-radius: 9px;
  background: rgba(250,250,245,0.96); color: #121614; font-weight: 650; font-size: 12.5px; transition: opacity 160ms, transform 160ms; pointer-events: none;
  box-shadow: 0 6px 24px rgba(0,0,0,0.35);
}
.tp-toast.show { opacity: 1; transform: translate(-50%, 0); }
.tp-toast.bad { background: #ffdcd8; color: #4a0d07; }

/* gate list */
.tp-gate {
  display: grid; grid-template-columns: 34px minmax(0, 1fr); align-items: center; gap: 8px; padding: 7px 6px 7px 7px;
  border-radius: 9px; border: 1px solid transparent; cursor: pointer; margin-bottom: 2px; position: relative;
}
.tp-gate:hover { background: rgba(255,255,255,0.05); }
.tp-gate.sel { background: rgba(124,199,255,0.1); border-color: rgba(124,199,255,0.3); }
.tp-gate.drop-before::before, .tp-gate.drop-after::after {
  content: ""; position: absolute; left: 6px; right: 6px; height: 2px; border-radius: 1px; background: var(--tp-sel);
}
.tp-gate.drop-before::before { top: -2px; }
.tp-gate.drop-after::after { bottom: -2px; }
.tp-gnum {
  width: 30px; height: 22px; border-radius: 11px; display: grid; place-items: center; font-weight: 800; font-size: 11.5px;
  border: 2px solid #4fb0ec; background: #0f1210; font-variant-numeric: tabular-nums; cursor: grab;
}
.tp-gnum.sf { border-color: #f2f2ee; background: repeating-conic-gradient(#f2f2ee 0 25%, #111 0 50%) 50% / 8px 8px; color: transparent; }
.tp-gnum.bad { border-color: var(--tp-bad); }
.tp-gnum.warn { border-color: var(--tp-warn); }
.tp-glabel { min-width: 0; }
.tp-glabel div:first-child { font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tp-gsub { color: var(--tp-muted); font-size: 11px; font-variant-numeric: tabular-nums; margin-top: 1px; }
.tp-gsub .bad { color: var(--tp-bad); }
.tp-gsub .warn { color: var(--tp-warn); }
.tp-gact {
  position: absolute; right: 4px; top: 50%; transform: translateY(-50%); display: flex; gap: 1px; padding: 2px 2px 2px 22px;
  border-radius: 8px; opacity: 0; pointer-events: none; transition: opacity 90ms;
  background: linear-gradient(90deg, rgba(27,34,31,0) 0, rgba(27,34,31,0.97) 20px);
}
.tp-gate:hover .tp-gact, .tp-gate.sel .tp-gact { opacity: 1; pointer-events: auto; }
/* the selected gate keeps its full name readable: its actions get a line of their own under the label */
.tp-gate.sel .tp-glabel div:first-child { white-space: normal; overflow-wrap: anywhere; }
.tp-gate.sel .tp-gact {
  position: static; transform: none; grid-column: 2; justify-self: start; padding: 2px 0 0; margin-left: -4px; background: none;
}
.tp-gdir { display: inline-flex; vertical-align: -3px; margin-left: 2px; color: var(--tp-text); opacity: 0.8; }
.tp-gact .tp-btn { width: 24px; height: 24px; padding: 0; border: none; background: transparent; border-radius: 6px; color: var(--tp-muted); }
.tp-gact .tp-btn:hover { background: rgba(255,255,255,0.1); color: var(--tp-text); }
.tp-dir svg { transition: transform 120ms; }
.tp-issues { padding: 2px 6px 8px 49px; margin-top: -2px; }
.tp-issue { font-size: 11px; display: flex; gap: 6px; align-items: baseline; color: var(--tp-muted); }
.tp-issue::before { content: ""; flex: none; width: 6px; height: 6px; border-radius: 3px; transform: translateY(-1px); background: var(--tp-warn); }
.tp-issue.error::before { background: var(--tp-bad); }
.tp-empty { color: var(--tp-muted); padding: 18px 12px; text-align: center; line-height: 1.5; }
.tp-empty b { color: var(--tp-text); }
.tp-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding: 10px 14px 4px; border-top: 1px solid var(--tp-line); }
.tp-stat-l { font-size: 10px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--tp-faint); font-weight: 700; }
.tp-stat-v { font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: 2px; }
.tp-stat-v small { font-size: 11px; color: var(--tp-muted); font-weight: 600; }

/* modal */
.tp-modal-bg { position: absolute; inset: 0; background: rgba(0,0,0,0.5); display: none; place-items: center; z-index: 5; }
.tp-modal-bg.show { display: grid; }
.tp-modal {
  width: min(560px, calc(100% - 40px)); background: var(--tp-panel-2); border: 1px solid var(--tp-line-2); border-radius: 14px;
  box-shadow: 0 24px 60px rgba(0,0,0,0.5); padding: 18px; display: flex; flex-direction: column; gap: 12px;
}
.tp-modal h3 { margin: 0; font-size: 15px; }
.tp-modal p { margin: 0; color: var(--tp-muted); font-size: 12.5px; }
.tp-modal textarea {
  width: 100%; height: 240px; resize: vertical; border-radius: 9px; border: 1px solid var(--tp-line-2); background: rgba(0,0,0,0.35);
  padding: 10px; font: 11.5px/1.45 ui-monospace, "SF Mono", Menlo, monospace !important; outline: none;
}
.tp-modal textarea:focus { border-color: var(--tp-sel); }
.tp-modal .tp-row { display: flex; gap: 8px; justify-content: flex-end; align-items: center; }
.tp-modal .tp-err { color: var(--tp-bad); font-size: 12px; margin-right: auto; }

@media (max-width: 1100px) {
  .tp-root { grid-template-columns: 200px minmax(0, 1fr) 260px; }
}
@media (max-width: 860px) {
  /* small windows: map on top, track list and gate list side by side underneath (the map key is dropped) */
  .tp-root { grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr); grid-template-rows: 56px minmax(0, 1fr) 236px; grid-template-areas: "head head" "map map" "left right"; }
  .tp-left { border-top: 1px solid var(--tp-line); }
  .tp-right { border-top: 1px solid var(--tp-line); }
  .tp-key-h, .tp-legend, .tp-brand span { display: none; }
  .tp-stats { padding-top: 6px; }
  .tp-stat-v { font-size: 14px; }
}
`;

/** Inline SVG icons (16px, currentColor). */
export const ICONS = {
  brand: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21V4"/><path d="M4 4h13l-2.5 4L17 12H4"/></svg>',
  select: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M5 3l14 8-6 1.5L10 19z"/></svg>',
  add: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="17" r="2.2"/><circle cx="19" cy="7" r="2.2"/><path d="M7 15.6l10-7.2"/><path d="M17 17v5M14.5 19.5h5"/></svg>',
  undo: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 010 11H11"/></svg>',
  redo: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 000 11H13"/></svg>',
  flip: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4v16M7 4L4 7M7 4l3 3"/><path d="M17 20V4M17 20l-3-3M17 20l3-3"/></svg>',
  trash: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
  fit: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  plus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  minus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14"/></svg>',
  label: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12l9-9h8v8l-9 9z"/><circle cx="15.5" cy="8.5" r="1.3"/></svg>',
  up: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg>',
  down: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
  x: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  arrow: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h15M13 6l6 6-6 6"/></svg>',
  both: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h16M8 8l-4 4 4 4M16 8l4 4-4 4"/></svg>',
  flag: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4M5 4h12l-2 4 2 4H5"/></svg>',
  play: '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l13-7.5z"/></svg>',
  close: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};
