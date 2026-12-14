// Scoped CSS for the garden designer overlay (injected once). Prefix: .gd- ("garden designer"). Same tokens, panels,
// buttons and typography as the track planner (src/track/editorStyles.ts) so the two read as siblings.
export const DESIGNER_CSS = /* css */ `
.gd-root {
  --gd-bg: rgba(9, 12, 10, 0.9);
  --gd-panel: rgba(20, 25, 22, 0.95);
  --gd-panel-2: rgba(30, 37, 33, 0.97);
  --gd-line: rgba(255, 255, 255, 0.08);
  --gd-line-2: rgba(255, 255, 255, 0.14);
  --gd-text: #e8eee9;
  --gd-muted: #95a39a;
  --gd-faint: #66736b;
  --gd-accent: #ffc53d;
  --gd-accent-ink: #231a02;
  --gd-good: #79d68e;
  --gd-warn: #ffb02e;
  --gd-bad: #ff6b5e;
  --gd-sel: #7cc7ff;
  --gd-lawn: rgb(86,138,56);
  --gd-dirt: rgb(128,96,66);
  --gd-gravel: rgb(178,170,154);
  --gd-water: rgb(66,96,112);
  position: absolute; inset: 0; z-index: 41;
  display: grid;
  grid-template-columns: 248px minmax(0, 1fr) 300px;
  grid-template-rows: 56px minmax(0, 1fr);
  grid-template-areas: "head head head" "left map right";
  background: radial-gradient(120% 120% at 50% 40%, rgba(12, 18, 14, 0.86) 0%, var(--gd-bg) 70%);
  backdrop-filter: blur(5px) saturate(0.7);
  -webkit-backdrop-filter: blur(5px) saturate(0.7);
  color: var(--gd-text);
  font: 13px/1.35 ui-sans-serif, -apple-system, "SF Pro Text", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  user-select: none; -webkit-user-select: none;
  opacity: 0; transition: opacity 140ms ease-out;
  pointer-events: auto;
}
.gd-root.gd-open { opacity: 1; }
.gd-root * { box-sizing: border-box; }
.gd-root button { font: inherit; color: inherit; }
.gd-root input { font: inherit; color: inherit; }
.gd-root input[type=text], .gd-root input[type=number] { user-select: text; -webkit-user-select: text; }
.gd-root svg { flex: none; }

/* header */
.gd-head {
  grid-area: head; display: flex; align-items: center; gap: 14px; padding: 0 14px 0 16px; min-width: 0;
  border-bottom: 1px solid var(--gd-line); background: linear-gradient(180deg, rgba(26,32,28,0.92), rgba(16,20,18,0.92));
}
.gd-brand { display: flex; align-items: center; gap: 9px; font-weight: 700; letter-spacing: 0.14em; font-size: 11px; color: var(--gd-muted); text-transform: uppercase; white-space: nowrap; }
.gd-brand svg { color: var(--gd-accent); }
.gd-name {
  flex: 0 1 300px; min-width: 120px; background: transparent; border: 1px solid transparent; border-radius: 7px;
  padding: 5px 8px; font-size: 17px !important; font-weight: 650; letter-spacing: -0.01em; outline: none;
}
.gd-name:hover:not(:disabled) { border-color: var(--gd-line-2); }
.gd-name:focus { border-color: var(--gd-sel); background: rgba(0,0,0,0.25); }
.gd-name:disabled { opacity: 1; cursor: default; }
.gd-chips { display: flex; flex-wrap: wrap; gap: 6px; flex: 1 1 auto; min-width: 0; height: 22px; overflow: hidden; }
.gd-chip {
  display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 9px; border-radius: 11px;
  font-size: 11.5px; font-weight: 600; white-space: nowrap; background: rgba(255,255,255,0.06); color: var(--gd-muted);
  font-variant-numeric: tabular-nums;
}
.gd-chip.good { background: rgba(121,214,142,0.12); color: var(--gd-good); }
.gd-chip.warn { background: rgba(255,176,46,0.13); color: var(--gd-warn); }
.gd-chip.bad { background: rgba(255,107,94,0.14); color: var(--gd-bad); }
.gd-chip.active { background: var(--gd-good); color: #0b1f10; }
.gd-dot { width: 6px; height: 6px; border-radius: 3px; background: currentColor; }

.gd-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 11px;
  border-radius: 8px; border: 1px solid var(--gd-line-2); background: rgba(255,255,255,0.04); cursor: pointer;
  font-weight: 600; font-size: 12.5px; white-space: nowrap; transition: background 100ms, border-color 100ms, transform 60ms;
}
.gd-btn:hover { background: rgba(255,255,255,0.1); border-color: rgba(255,255,255,0.22); }
.gd-btn:active { transform: translateY(1px); }
.gd-btn:disabled { opacity: 0.38; cursor: default; pointer-events: none; }
.gd-btn.primary { background: var(--gd-accent); color: var(--gd-accent-ink); border-color: transparent; box-shadow: 0 2px 14px rgba(255,197,61,0.25); }
.gd-btn.primary:hover { background: #ffd366; }
.gd-btn.danger:hover { background: rgba(255,107,94,0.18); border-color: rgba(255,107,94,0.5); color: #ffd0cb; }
.gd-btn.ghost { border-color: transparent; background: transparent; }
.gd-btn.ghost:hover { background: rgba(255,255,255,0.08); }
.gd-btn.sm { height: 26px; padding: 0 8px; font-size: 12px; border-radius: 7px; }
.gd-btn.icon { width: 30px; padding: 0; }
.gd-btn.sm.icon { width: 26px; }
.gd-kbd { font: 600 10px ui-monospace, "SF Mono", Menlo, monospace; padding: 1px 4px; border-radius: 4px; background: rgba(255,255,255,0.1); color: var(--gd-muted); }
.gd-btn.primary .gd-kbd { background: rgba(0,0,0,0.12); color: rgba(35,26,2,0.7); }

/* side panels */
.gd-left, .gd-right { min-height: 0; display: flex; flex-direction: column; background: var(--gd-panel); }
.gd-left { grid-area: left; border-right: 1px solid var(--gd-line); }
.gd-right { grid-area: right; border-left: 1px solid var(--gd-line); }
.gd-sec-h {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 14px 8px;
  font-size: 10.5px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--gd-muted);
}
.gd-sec-h .gd-count { letter-spacing: 0.02em; color: var(--gd-faint); font-variant-numeric: tabular-nums; }
.gd-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0 8px 8px; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,0.15) transparent; }
.gd-foot { border-top: 1px solid var(--gd-line); padding: 10px 10px 12px; display: flex; flex-wrap: wrap; gap: 6px; }
.gd-foot .gd-btn { flex: 1 1 auto; }
.gd-foot .gd-btn.wide { flex-basis: 100%; }

/* garden list */
.gd-garden {
  position: relative; display: grid; grid-template-columns: 58px minmax(0, 1fr); gap: 10px; align-items: center;
  padding: 8px 8px 8px 11px; border-radius: 9px; cursor: pointer; margin-bottom: 3px; border: 1px solid transparent; transition: background 90ms;
}
.gd-garden:hover { background: rgba(255,255,255,0.05); }
.gd-garden.sel { background: rgba(124,199,255,0.1); border-color: rgba(124,199,255,0.28); }
.gd-garden.sel::before { content: ""; position: absolute; left: 3px; top: 12px; bottom: 12px; width: 3px; border-radius: 2px; background: var(--gd-sel); }
.gd-thumb { width: 58px; height: 42px; border-radius: 5px; background: rgba(0,0,0,0.3); display: grid; place-items: center; overflow: hidden; }
.gd-thumb canvas, .gd-thumb svg { display: block; max-width: 100%; max-height: 100%; }
.gd-gname { font-weight: 650; font-size: 13.5px; display: flex; align-items: center; gap: 6px; min-width: 0; }
.gd-gname span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gd-gname input {
  width: 100%; min-width: 0; height: 24px; padding: 0 6px; border-radius: 6px; border: 1px solid var(--gd-sel); background: rgba(0,0,0,0.35);
  font-weight: 650; font-size: 13px; outline: none;
}
.gd-gsub { color: var(--gd-muted); font-size: 11.5px; margin-top: 3px; font-variant-numeric: tabular-nums; display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.gd-gsub span:first-child { margin-right: auto; }
.gd-tag { font-size: 9.5px; font-weight: 800; letter-spacing: 0.08em; padding: 1px 5px; border-radius: 4px; flex: none; }
.gd-tag.live { background: var(--gd-good); color: #0b1f10; }
.gd-tag.builtin { border: 1px solid var(--gd-line-2); color: var(--gd-faint); }
.gd-gact {
  position: absolute; right: 5px; top: 6px; display: flex; gap: 1px; padding: 2px 2px 2px 16px; border-radius: 8px;
  opacity: 0; pointer-events: none; transition: opacity 90ms;
  background: linear-gradient(90deg, rgba(27,34,31,0) 0, rgba(27,34,31,0.97) 14px);
}
.gd-garden:hover .gd-gact { opacity: 1; pointer-events: auto; }
.gd-garden.renaming .gd-gact { display: none; }
.gd-gact .gd-btn { width: 24px; height: 24px; padding: 0; border: none; background: transparent; border-radius: 6px; color: var(--gd-muted); }
.gd-gact .gd-btn:hover { background: rgba(255,255,255,0.1); color: var(--gd-text); }
.gd-gact .gd-btn.danger:hover { color: #ffd0cb; background: rgba(255,107,94,0.18); }
.gd-cta { margin: 10px 4px 4px; padding: 12px; border-radius: 10px; border: 1px dashed rgba(255,197,61,0.35); color: var(--gd-muted); font-size: 12px; line-height: 1.45; }
.gd-cta b { color: var(--gd-text); }
.gd-cta .gd-btn { margin-top: 9px; width: 100%; }

/* map */
.gd-map { grid-area: map; position: relative; min-width: 0; min-height: 0; overflow: hidden; container: gdmap / inline-size; }
.gd-map canvas.gd-canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
.gd-bars { position: absolute; left: 12px; top: 12px; right: 12px; display: flex; flex-direction: column; align-items: flex-start; gap: 8px; pointer-events: none; }
.gd-bar {
  display: flex; align-items: center; gap: 4px; padding: 4px; border-radius: 11px; pointer-events: auto; max-width: 100%; flex-wrap: wrap;
  background: rgba(16,20,18,0.92); border: 1px solid var(--gd-line-2); box-shadow: 0 6px 24px rgba(0,0,0,0.35);
}
.gd-bar .gd-sep { width: 1px; align-self: stretch; margin: 4px 3px; background: var(--gd-line-2); }
.gd-bar .gd-btn { border-color: transparent; background: transparent; height: 30px; }
.gd-bar .gd-btn:hover { background: rgba(255,255,255,0.09); }
.gd-bar .gd-btn.on { background: rgba(124,199,255,0.18); color: #d4ecff; }
.gd-bar .gd-btn.surf.on { background: rgba(255,197,61,0.17); color: #ffe7a8; box-shadow: inset 0 0 0 1px rgba(255,197,61,0.45); }
.gd-sw { width: 14px; height: 14px; border-radius: 50%; flex: none; box-shadow: inset 0 0 0 1px rgba(255,255,255,0.25), 0 1px 2px rgba(0,0,0,0.4); }
.gd-sw.lawn { background: radial-gradient(circle at 35% 30%, #8cc260, var(--gd-lawn) 60%); }
.gd-sw.dirt { background: radial-gradient(circle at 35% 30%, #b08660, var(--gd-dirt) 60%); }
.gd-sw.gravel { background: radial-gradient(circle at 35% 30%, #e4ddd0, var(--gd-gravel) 55%, #8f887a); }
.gd-sw.water { background: radial-gradient(circle at 35% 30%, #9cc0d2, var(--gd-water) 60%); }
.gd-opts { padding: 4px 10px 4px 12px; gap: 10px; min-height: 40px; font-size: 12px; color: var(--gd-muted); }
.gd-radius { display: inline-flex; align-items: center; gap: 6px; }
.gd-radius input { width: 66px; padding: 4px 6px; border-radius: 6px; color: var(--gd-text); font-variant-numeric: tabular-nums;
  background: rgba(0,0,0,0.25); border: 1px solid var(--gd-line-2); color-scheme: dark; }
.gd-opts select { font: inherit; font-weight: 600; padding: 5px 9px; background: var(--gd-panel-2); color: var(--gd-text);
  border: 1px solid var(--gd-line-2); border-radius: 7px; color-scheme: dark; }
.gd-opts b { color: var(--gd-text); font-weight: 650; }
.gd-opts .gd-val { font-variant-numeric: tabular-nums; color: var(--gd-text); font-weight: 650; min-width: 46px; }
.gd-opts .gd-range { width: 150px; }
.gd-opts .gd-btn { border: 1px solid var(--gd-line-2); background: rgba(255,255,255,0.04); height: 28px; }
.gd-opts .gd-seg { display: inline-grid; grid-template-columns: auto auto; padding: 2px; gap: 2px; }
.gd-opts .gd-seg button { height: 24px; padding: 0 8px; font-size: 11.5px; }
.gd-opts .gd-range.soft { width: 120px; }
.gd-opts.h .gd-range { width: 104px; }
.gd-opts.h { gap: 8px; }
.gd-opts .gd-word { color: var(--gd-text); font-weight: 650; min-width: 74px; }
.gd-opts .gd-pill { height: 24px; }
.gd-opts .gd-range:disabled { opacity: 0.35; }
.gd-sw.cone { border-radius: 3px; background: linear-gradient(#f05a14 0 40%, #f4f1e8 40% 58%, #f05a14 58%); }
.gd-vbar { position: absolute; right: 12px; bottom: 14px; display: flex; flex-direction: column; gap: 2px; padding: 4px; border-radius: 11px; background: rgba(16,20,18,0.92); border: 1px solid var(--gd-line-2); box-shadow: 0 6px 24px rgba(0,0,0,0.35); }
.gd-vbar .gd-btn { border-color: transparent; background: transparent; }
.gd-vbar .gd-btn:hover { background: rgba(255,255,255,0.09); }
.gd-vbar .gd-btn.on { background: rgba(124,199,255,0.18); color: #d4ecff; }
.gd-zoom { font: 600 10px ui-monospace, "SF Mono", Menlo, monospace; color: var(--gd-muted); text-align: center; padding: 3px 0 2px; pointer-events: none; }
.gd-hintwrap { position: absolute; bottom: 14px; left: 12px; right: 60px; display: flex; justify-content: center; pointer-events: none; }
.gd-hint {
  max-width: 100%; min-width: 0; padding: 7px 13px; border-radius: 9px; background: rgba(12,15,13,0.88); border: 1px solid var(--gd-line-2);
  color: #d5ddd7; font-size: 12.5px; line-height: 1.4; text-align: center; pointer-events: none;
}
.gd-hint-t { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.gd-hint b { color: var(--gd-accent); font-weight: 650; }
.gd-toast {
  position: absolute; left: 50%; bottom: 80px; transform: translate(-50%, 8px); max-width: calc(100% - 40px); opacity: 0; padding: 7px 14px; border-radius: 9px;
  background: rgba(250,250,245,0.96); color: #121614; font-weight: 650; font-size: 12.5px; transition: opacity 160ms, transform 160ms; pointer-events: none;
  box-shadow: 0 6px 24px rgba(0,0,0,0.35); white-space: nowrap;
}
.gd-toast.show { opacity: 1; transform: translate(-50%, 0); }
.gd-toast.bad { background: #ffdcd8; color: #4a0d07; }

/* built-in preview card */
.gd-card {
  position: absolute; inset: 0; display: none; align-items: center; justify-content: center; padding: 24px;
}
.gd-card.show { display: flex; }
.gd-card-in {
  width: min(720px, 100%); max-height: 100%; overflow: auto; background: var(--gd-panel-2); border: 1px solid var(--gd-line-2); border-radius: 16px;
  box-shadow: 0 24px 60px rgba(0,0,0,0.5); padding: 18px; display: flex; flex-direction: column; gap: 14px;
}
.gd-card-pic { border-radius: 10px; overflow: hidden; background: #1a1612; }
.gd-card-pic canvas { width: 100%; max-height: min(58vh, 480px); object-fit: contain; display: block; }
.gd-card-pic:has(canvas) { flex-shrink: 0; }
.gd-card-pic svg { display: block; width: 100%; height: auto; max-height: calc(100vh - 56px - 48px - 36px - 200px); }
.gd-card h2 { margin: 0; font-size: 19px; letter-spacing: -0.01em; display: flex; align-items: center; gap: 10px; }
.gd-card p { margin: 0; color: var(--gd-muted); font-size: 13px; line-height: 1.5; }
.gd-card .gd-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.gd-card .gd-row .gd-note { margin-left: auto; color: var(--gd-faint); font-size: 12px; }

/* right panel */
.gd-sec { padding: 0 14px 14px; border-bottom: 1px solid var(--gd-line); }
.gd-sec:last-child { border-bottom: none; }
.gd-right .gd-sec-h { padding-left: 0; padding-right: 0; }
.gd-field { display: grid; grid-template-columns: 46px minmax(0, 1fr) 62px; gap: 8px; align-items: center; margin-bottom: 6px; }
.gd-field label { color: var(--gd-muted); font-size: 12px; }
.gd-num {
  display: flex; align-items: center; height: 28px; border-radius: 7px; border: 1px solid var(--gd-line-2); background: rgba(0,0,0,0.25); padding: 0 6px 0 0;
}
.gd-num:focus-within { border-color: var(--gd-sel); }
.gd-num input { width: 100%; min-width: 0; height: 100%; border: none; background: transparent; outline: none; text-align: right; padding: 0 3px 0 6px; font-variant-numeric: tabular-nums; font-weight: 650; -moz-appearance: textfield; }
.gd-num input::-webkit-outer-spin-button, .gd-num input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.gd-num span { color: var(--gd-faint); font-size: 11px; }
.gd-rangewrap { position: relative; height: 24px; display: flex; align-items: center; }
.gd-range { -webkit-appearance: none; appearance: none; width: 100%; height: 22px; margin: 0; background: transparent; cursor: pointer; --p: 50%; }
.gd-range:focus { outline: none; }
.gd-range::-webkit-slider-runnable-track { height: 4px; border-radius: 2px; background: linear-gradient(90deg, var(--gd-accent) var(--p), rgba(255,255,255,0.16) var(--p)); }
.gd-range::-moz-range-track { height: 4px; border-radius: 2px; background: linear-gradient(90deg, var(--gd-accent) var(--p), rgba(255,255,255,0.16) var(--p)); }
.gd-range::-webkit-slider-thumb { -webkit-appearance: none; width: 14px; height: 14px; margin-top: -5px; border-radius: 50%; background: #fff; border: none; box-shadow: 0 1px 4px rgba(0,0,0,0.55); }
.gd-range::-moz-range-thumb { width: 14px; height: 14px; border-radius: 50%; background: #fff; border: none; box-shadow: 0 1px 4px rgba(0,0,0,0.55); }
.gd-range:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 3px rgba(124,199,255,0.5); }
.gd-tick { position: absolute; top: 15px; width: 2px; height: 6px; margin-left: -1px; border-radius: 1px; background: rgba(232,238,233,0.55); pointer-events: none; }
.gd-tick::after { content: attr(data-l); position: absolute; top: 5px; left: 50%; transform: translateX(-50%); font-size: 8.5px; font-weight: 700; color: var(--gd-faint); white-space: nowrap; }
.gd-presets { display: flex; flex-wrap: wrap; gap: 5px; margin: 12px 0 8px 54px; }
.gd-pill { height: 22px; padding: 0 8px; border-radius: 11px; border: 1px solid var(--gd-line-2); background: transparent; color: var(--gd-muted); font-size: 11px !important; font-weight: 650; cursor: pointer; font-variant-numeric: tabular-nums; }
.gd-pill:hover { color: var(--gd-text); border-color: rgba(255,255,255,0.3); }
.gd-pill.on { color: var(--gd-accent); border-color: rgba(255,197,61,0.5); background: rgba(255,197,61,0.08); }
.gd-area { display: flex; align-items: baseline; gap: 8px; margin-top: 4px; font-variant-numeric: tabular-nums; }
.gd-area b { font-size: 16px; font-weight: 700; }
.gd-area span { color: var(--gd-muted); font-size: 11.5px; }
.gd-note { display: flex; gap: 7px; align-items: flex-start; margin-top: 8px; font-size: 11.5px; line-height: 1.4; color: var(--gd-muted); }
.gd-note svg { width: 14px; height: 14px; margin-top: 1px; }
.gd-note.warn { color: #f3cf8c; }
.gd-note.warn svg { color: var(--gd-warn); }
.gd-cover { display: flex; height: 10px; border-radius: 5px; overflow: hidden; background: rgba(255,255,255,0.06); margin: 2px 0 10px; }
.gd-cover i { display: block; height: 100%; transition: width 160ms; }
.gd-legend { display: grid; grid-template-columns: 14px 1fr auto auto; gap: 6px 8px; align-items: center; font-size: 12px; font-variant-numeric: tabular-nums; }
.gd-legend .gd-sw { width: 12px; height: 12px; }
.gd-legend .gd-pct { color: var(--gd-text); font-weight: 650; text-align: right; }
.gd-legend .gd-m2 { color: var(--gd-faint); text-align: right; min-width: 58px; }
.gd-puddle {
  display: grid; grid-template-columns: 14px minmax(0, 1fr) auto; gap: 8px; align-items: center; padding: 5px 4px 5px 6px; border-radius: 8px; cursor: pointer;
  border: 1px solid transparent; font-size: 12.5px;
}
.gd-puddle:hover { background: rgba(255,255,255,0.05); }
.gd-puddle.sel { background: rgba(124,199,255,0.1); border-color: rgba(124,199,255,0.3); }
.gd-puddle small { color: var(--gd-muted); font-size: 11px; font-variant-numeric: tabular-nums; margin-left: 6px; }
.gd-puddle .gd-btn { width: 24px; height: 24px; padding: 0; border: none; background: transparent; color: var(--gd-muted); }
.gd-puddle .gd-btn:hover { color: #ffd0cb; background: rgba(255,107,94,0.18); }
.gd-empty { color: var(--gd-muted); font-size: 12px; line-height: 1.45; padding: 2px 0; }
.gd-empty b { color: var(--gd-text); }
.gd-seg { display: grid; grid-template-columns: 1fr 1fr; padding: 3px; gap: 3px; border-radius: 9px; background: rgba(0,0,0,0.3); border: 1px solid var(--gd-line); }
.gd-seg button { height: 28px; border: none; border-radius: 7px; background: transparent; color: var(--gd-muted); font-weight: 650; font-size: 12px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 5px; white-space: nowrap; padding: 0 4px; }
.gd-seg button:hover { color: var(--gd-text); }
.gd-seg button.on { background: rgba(255,255,255,0.12); color: var(--gd-text); box-shadow: 0 1px 3px rgba(0,0,0,0.35); }
.gd-scale { display: flex; justify-content: space-between; font-size: 10.5px; color: var(--gd-faint); margin-top: 1px; }
.gd-bumpv { font-variant-numeric: tabular-nums; color: var(--gd-text); font-weight: 650; font-size: 12px; letter-spacing: 0; text-transform: none; }
.gd-keys { display: grid; grid-template-columns: auto 1fr; gap: 5px 10px; align-items: center; font-size: 11.5px; color: var(--gd-muted); }
.gd-keys span:nth-child(odd) { display: flex; gap: 3px; justify-content: flex-end; }
.gd-area + .gd-feat { margin-top: 8px; }
.gd-feat { display: grid; grid-template-columns: 110px 1fr; gap: 6px 10px; font-size: 12px; }
.gd-feat div:nth-child(odd) { color: var(--gd-text); font-weight: 600; }
.gd-feat div:nth-child(even) { color: var(--gd-muted); }

/* modal */
.gd-modal-bg { position: absolute; inset: 0; background: rgba(0,0,0,0.5); display: none; place-items: center; z-index: 5; }
.gd-modal-bg.show { display: grid; }
.gd-modal {
  width: min(560px, calc(100% - 40px)); max-height: calc(100% - 40px); overflow: auto; background: var(--gd-panel-2); border: 1px solid var(--gd-line-2); border-radius: 14px;
  box-shadow: 0 24px 60px rgba(0,0,0,0.5); padding: 18px; display: flex; flex-direction: column; gap: 12px;
}
.gd-modal.wide { width: min(760px, calc(100% - 40px)); }
.gd-modal > * { flex-shrink: 0; }
.gd-modal h3 { margin: 0; font-size: 15px; }
.gd-modal p { margin: 0; color: var(--gd-muted); font-size: 12.5px; }
.gd-modal .gd-row { display: flex; gap: 8px; justify-content: flex-end; align-items: center; flex-wrap: wrap; }
.gd-modal .gd-row.left { justify-content: flex-start; }
.gd-modal .gd-lbl { font-size: 10.5px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--gd-muted); margin-top: 4px; }
.gd-tpls { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.gd-tpl {
  display: flex; flex-direction: column; gap: 6px; padding: 8px; border-radius: 11px; border: 1px solid var(--gd-line-2); background: rgba(255,255,255,0.03);
  cursor: pointer; text-align: left; transition: border-color 100ms, background 100ms;
}
.gd-tpl:hover { border-color: rgba(255,255,255,0.28); background: rgba(255,255,255,0.06); }
.gd-tpl.on { border-color: var(--gd-accent); background: rgba(255,197,61,0.08); box-shadow: 0 0 0 1px var(--gd-accent) inset; }
.gd-tpl .gd-tpl-pic { height: clamp(56px, calc(12vh - 4px), 104px); border-radius: 7px; background: rgba(0,0,0,0.3); display: grid; place-items: center; overflow: hidden; }
.gd-tpl .gd-tpl-pic canvas { display: block; }
.gd-tpl b { font-size: 13px; }
.gd-tpl small { color: var(--gd-muted); font-size: 11.5px; line-height: 1.35; }
.gd-modal .gd-sizes { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.gd-modal .gd-num { width: 96px; }
.gd-modal .gd-x { color: var(--gd-faint); }
.gd-modal input.gd-text {
  height: 32px; border-radius: 8px; border: 1px solid var(--gd-line-2); background: rgba(0,0,0,0.3); padding: 0 10px; outline: none; font-weight: 600; width: 100%;
}
.gd-modal input.gd-text:focus { border-color: var(--gd-sel); }
.gd-modal .gd-area-note { color: var(--gd-muted); font-size: 12px; margin-left: 4px; font-variant-numeric: tabular-nums; }

/* the map's tool bars shed detail as the map gets narrower (keys stay in tooltips, the hint and the key list) */
@container gdmap (max-width: 1020px) { .gd-bar .gd-kbd { display: none; } }
@container gdmap (max-width: 880px) { .gd-tools .gd-btn:not(.icon) { padding-inline: 5px; gap: 4px; } }
@container gdmap (max-width: 740px) { .gd-bar .gd-tl, .gd-bar .gd-sl { display: none; } .gd-opts .gd-range { width: 110px; } }
@container gdmap (max-width: 520px) { .gd-bar .surf span:nth-child(2) { display: none; } .gd-hintwrap { display: none !important; } }
@media (max-width: 1180px) {
  .gd-root { grid-template-columns: 214px minmax(0, 1fr) 272px; }
}
@media (max-width: 900px) {
  .gd-root { grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); grid-template-rows: 56px minmax(0, 1fr) 250px; grid-template-areas: "head head" "map map" "left right"; }
  .gd-left, .gd-right { border-top: 1px solid var(--gd-line); }
  .gd-brand span, .gd-chips { display: none; }
  .gd-tpls { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 570px) {
  .gd-head { padding: 0 8px; gap: 6px; }
  .gd-head .gd-brand, .gd-head .gd-kbd, .gd-head [data-act="play"] span { display: none; }
  .gd-head .gd-name { min-width: 0; }
  .gd-head .gd-btn { padding-inline: 8px; }
  .gd-foot { padding: 6px; gap: 3px; }
  .gd-foot .gd-btn { padding-inline: 5px; }
}
`;

const svg = (body: string, size = 16, extra = '') =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra}>${body}</svg>`;

/** Inline SVG icons (currentColor). */
export const ICONS = {
  brand: svg('<path d="M12 21v-8"/><path d="M12 13c0-4 2.5-7 7-7 0 4.2-2.8 7-7 7z"/><path d="M12 15c0-3-2-5.5-6-5.5 0 3.3 2.4 5.5 6 5.5z"/><path d="M4 21h16"/>', 18),
  brush: svg('<path d="M18.4 3.6a2 2 0 012.9 2.9l-8.6 8.6-2.9-2.9z"/><path d="M9.8 12.2c-2.4 0-4.3 1.9-4.3 4.3 0 1.6-1 2.6-2.5 2.9 1.1 1.1 2.7 1.6 4.3 1.6 2.9 0 5.2-2.3 5.2-5.2"/>'),
  line: svg('<circle cx="5" cy="19" r="2"/><circle cx="19" cy="5" r="2"/><path d="M6.5 17.5l11-11"/>'),
  puddle: svg('<path d="M12 3.5c3 3.8 5.5 6.9 5.5 10a5.5 5.5 0 01-11 0c0-3.1 2.5-6.2 5.5-10z"/><path d="M9.5 14.5a2.6 2.6 0 002.5 2.4"/>'),
  fill: svg('<path d="M5 11.5L11.5 5l7 7-6.5 6.5a1.5 1.5 0 01-2.1 0L5 13.6a1.5 1.5 0 010-2.1z"/><path d="M5 12h13.5"/><path d="M20 15.5s1.6 1.9 1.6 3a1.6 1.6 0 01-3.2 0c0-1.1 1.6-3 1.6-3z"/><path d="M9 3l2.5 2"/>'),
  undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 010 11H11"/>'),
  redo: svg('<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 000 11H13"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  minus: svg('<path d="M5 12h14"/>'),
  fit: svg('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'),
  grid: svg('<rect x="3.5" y="3.5" width="17" height="17" rx="1.5"/><path d="M3.5 9.2h17M3.5 14.8h17M9.2 3.5v17M14.8 3.5v17"/>'),
  play: '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"/></svg>',
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>', 16, ' stroke-width="2.2"'),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>', 15),
  copy: svg('<rect x="8.5" y="8.5" width="12" height="12" rx="2"/><path d="M15.5 8.5V5.5a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2h3"/>', 15),
  pencil: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>', 15),
  newg: svg('<path d="M12 5v14M5 12h14"/>', 15),
  warn: svg('<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5M12 17.5h.01"/>'),
  info: svg('<circle cx="12" cy="12" r="9.5"/><path d="M12 11v5.5M12 7.6h.01"/>'),
  lamp: svg('<path d="M12 21V10"/><path d="M8 21h8"/><path d="M8.5 10h7l-1.2-4.5h-4.6z"/><path d="M12 3v1"/>', 15),
  noLamp: svg('<path d="M12 21v-8"/><path d="M8 21h8"/><path d="M8.5 10h7l-1.2-4.5h-4.6z"/><path d="M4 4l16 16"/>', 15),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 13),
  /** a mound with a slope arrow */
  height: svg('<path d="M2.5 19.5c3.2 0 4.6-8 9.5-8s6.3 8 9.5 8"/><path d="M12 3.5v5M9.8 5.7L12 3.5l2.2 2.2"/>'),
  /** traffic cone */
  scenery: svg('<path d="M12 21v-7m-4 7h8M7 16a5 5 0 0 1-1-9.9A6 6 0 0 1 18 6a5 5 0 0 1-1 10H7Z"/>'),
  cone: svg('<path d="M4 20.5h16"/><path d="M6.5 20.5L10.6 4h2.8l4.1 16.5"/><path d="M8.6 12.5h6.8M7.5 16.5h9"/>'),
  flatten: svg('<path d="M3 17h18"/><path d="M5.5 13.5c2-3 4-4.5 6.5-4.5s4.5 1.5 6.5 4.5" stroke-dasharray="2.2 2.4"/><path d="M12 5v4.5M10 7.5l2 2 2-2"/>'),
  dot: '<span class="gd-dot"></span>',
};
