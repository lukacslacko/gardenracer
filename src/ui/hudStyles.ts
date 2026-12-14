// HUD stylesheet (injected once). Glassy, compact, legible over bright lawn and dark night alike.
// System font stack only (no external fonts). Owner: camera-input-hud.

export const HUD_CSS = /* css */ `
.gr-hud {
  --gr-font: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --gr-num: ui-rounded, "SF Pro Rounded", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --gr-text: #f5f8f2;
  --gr-dim: rgba(236, 244, 232, 0.64);
  --gr-faint: rgba(236, 244, 232, 0.38);
  --gr-line: rgba(255, 255, 255, 0.13);
  --gr-glass-a: rgba(26, 32, 28, 0.56);
  --gr-glass-b: rgba(8, 11, 10, 0.44);
  --gr-accent: #b9f15c;
  --gr-accent-ink: #13260f;
  --gr-sun: #ffd447;
  --gr-good: #48e38b;
  --gr-bad: #ff6159;
  --gr-best: #ffcf3d;
  --gr-shadow: 0 12px 32px -12px rgba(0, 0, 0, 0.55);
  position: absolute; inset: 0; overflow: hidden; pointer-events: none; user-select: none; -webkit-user-select: none;
  font-family: var(--gr-font); color: var(--gr-text); font-size: 14px; line-height: 1.3;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
  -webkit-font-smoothing: antialiased;
}
.gr-hud.gr-night { --gr-text: #e3e8de; --gr-dim: rgba(222, 230, 216, 0.56); --gr-faint: rgba(222, 230, 216, 0.32); --gr-line: rgba(255, 255, 255, 0.1); }
.gr-hud.gr-lowfx { --gr-glass-a: rgba(26, 32, 28, 0.78); --gr-glass-b: rgba(10, 13, 12, 0.7); }
.gr-hud.gr-lowfx *, .gr-hud.gr-lowfx .gr-layer { -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
.gr-hud * { box-sizing: border-box; }
.gr-hud svg { display: block; }
.gr-panel {
  background: linear-gradient(160deg, var(--gr-glass-a), var(--gr-glass-b));
  -webkit-backdrop-filter: blur(12px) saturate(1.35); backdrop-filter: blur(12px) saturate(1.35);
  border: 1px solid var(--gr-line); border-radius: 14px;
  box-shadow: var(--gr-shadow), inset 0 1px 0 rgba(255, 255, 255, 0.07);
}
.gr-num { font-family: var(--gr-num); font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1; }
.gr-sep { opacity: 0.7; }
.gr-label { font-size: 10.5px; font-weight: 700; letter-spacing: 0.13em; text-transform: uppercase; color: var(--gr-dim); }

/* ---- top-left: brand + lap panel ---------------------------------------------------------------- */
.gr-tl { position: absolute; left: 16px; top: 14px; display: flex; flex-direction: column; gap: 10px; width: 262px; }
.gr-brand { display: flex; align-items: center; gap: 8px; padding-left: 2px; }
.gr-brand .gr-logo { width: 24px; height: 24px; filter: drop-shadow(0 2px 4px rgba(0,0,0,.35)); }
.gr-brand .gr-wordmark { font-weight: 850; font-size: 13px; letter-spacing: 0.2em; text-transform: uppercase; }
.gr-brand .gr-wordmark b { color: var(--gr-accent); font-weight: 850; }

.gr-lap { padding: 11px 14px 12px; transition: opacity .3s; }
.gr-lap-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.gr-lap-track { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gr-lap-count { font-size: 11px; font-weight: 700; letter-spacing: .12em; color: var(--gr-dim); white-space: nowrap; }
.gr-lap-count b { color: var(--gr-text); font-size: 15px; letter-spacing: 0; margin-left: 3px; }
.gr-lap-main { display: flex; align-items: center; justify-content: space-between; margin-top: 2px; min-height: 42px; }
.gr-clock { font-size: 34px; font-weight: 750; letter-spacing: -0.01em; line-height: 1.1; transition: color .25s, opacity .25s; }
.gr-clock.gr-idle { color: var(--gr-faint); }
.gr-clock.gr-void { color: var(--gr-dim); opacity: .7; }
.gr-void-tag { display: inline-block; margin-right: 7px; padding: 1px 6px; border-radius: 5px; font-size: 10px; font-weight: 900; letter-spacing: .12em;
  color: #2b0705; background: var(--gr-bad); text-shadow: none; vertical-align: 1px; }
.gr-delta {
  font-family: var(--gr-num); font-variant-numeric: tabular-nums; font-size: 13px; font-weight: 800;
  padding: 3px 8px; border-radius: 999px; opacity: 0; transform: translateX(6px);
  transition: opacity .25s, transform .25s; text-shadow: none;
}
.gr-delta.gr-show { opacity: 1; transform: none; }
.gr-delta.gr-good { color: #0b2a17; background: var(--gr-good); }
.gr-delta.gr-bad { color: #2e0907; background: var(--gr-bad); }
.gr-delta.gr-neutral { color: var(--gr-text); background: rgba(255,255,255,.16); }
.gr-gates { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.gr-gatebar { flex: 1; display: flex; gap: 3px; height: 5px; }
.gr-gatebar i { flex: 1; border-radius: 3px; background: rgba(255,255,255,.17); transition: background .25s, box-shadow .25s; }
.gr-gatebar i.gr-on { background: var(--gr-accent); box-shadow: 0 0 8px rgba(185,241,92,.45); }
.gr-gatebar i.gr-next { background: rgba(255,255,255,.5); animation: gr-pulse 1.1s ease-in-out infinite; }
.gr-gatebar i.gr-miss { background: var(--gr-bad); box-shadow: 0 0 8px rgba(255,97,89,.45); }
.gr-gatebar i.gr-fin:not(.gr-on):not(.gr-next) { background: repeating-linear-gradient(90deg, rgba(255,255,255,.55) 0 3px, rgba(0,0,0,.35) 3px 6px); }
.gr-nextgate { display: flex; align-items: baseline; gap: 7px; margin-top: 6px; font-size: 12px; color: var(--gr-text); white-space: nowrap; overflow: hidden; }
.gr-nextgate .gr-label { flex: none; color: #ffd21a; }
.gr-nextgate.gr-back .gr-label { color: var(--gr-bad); animation: gr-pulse 1.1s ease-in-out infinite; }
.gr-hist { margin-top: 8px; padding-top: 6px; border-top: 1px solid rgba(255,255,255,.09); }
.gr-hist-btn { pointer-events: auto; cursor: pointer; display: flex; align-items: center; justify-content: space-between; width: 100%; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-shadow: inherit; }
.gr-hist-btn:focus-visible { outline: 2px solid var(--gr-accent); outline-offset: 2px; }
.gr-hist-chev { font-size: 15px; line-height: 1; color: var(--gr-dim); transition: transform .2s; }
.gr-hist-chev.gr-open { transform: rotate(90deg); }
.gr-hist-list { display: flex; flex-direction: column; gap: 1px; margin-top: 4px; }
.gr-hist-list:empty { display: none; }
.gr-hist-row { display: grid; grid-template-columns: 22px auto 1fr auto; align-items: baseline; gap: 6px; font-size: 12px; line-height: 1.35; color: var(--gr-dim); }
.gr-hist-n { text-align: right; font-size: 11px; color: var(--gr-faint); }
.gr-hist-t { font-weight: 700; color: var(--gr-text); }
.gr-hist-note { font-size: 10.5px; font-weight: 700; color: #ffd21a; }
.gr-hist-d { grid-column: 4; text-align: right; font-size: 11.5px; font-weight: 700; }
.gr-hist-best .gr-hist-t, .gr-hist-star { color: var(--gr-best); }
.gr-hist-star { font-size: 10px; letter-spacing: .12em; text-transform: uppercase; }
.gr-hist-void .gr-hist-t { text-decoration: line-through; color: var(--gr-faint); font-weight: 600; }
.gr-hist-void .gr-hist-d { grid-column: 3 / 5; color: var(--gr-bad); font-size: 10.5px; }
.gr-nextgate b { font-weight: 650; overflow: hidden; text-overflow: ellipsis; }
.gr-gatetext { font-size: 11.5px; font-weight: 700; color: var(--gr-dim); min-width: 44px; text-align: right; }
.gr-hint { font-size: 12px; color: var(--gr-dim); margin-top: 7px; }
.gr-hint kbd { font-size: 10.5px; }
.gr-lap-times { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 9px; padding-top: 9px; border-top: 1px solid rgba(255,255,255,.09); }
.gr-lap-times div { display: flex; flex-direction: column; gap: 1px; }
.gr-lap-times .gr-v { font-size: 14px; font-weight: 700; }
.gr-lap-times .gr-best .gr-v { color: var(--gr-best); }
.gr-notrack { display: flex; align-items: center; gap: 9px; font-size: 12.5px; color: var(--gr-dim); }
.gr-notrack svg { width: 18px; height: 18px; color: var(--gr-accent); flex: none; }

/* ---- top-right: buttons ------------------------------------------------------------------------- */
.gr-tr { position: absolute; right: 16px; top: 14px; display: flex; align-items: center; gap: 8px; }
.gr-fps { font-size: 11.5px; font-weight: 700; color: var(--gr-dim); padding: 0 6px; }
.gr-iconbtn {
  pointer-events: auto; width: 38px; height: 38px; border-radius: 50%; display: grid; place-items: center;
  color: var(--gr-text); cursor: pointer; padding: 0; font: inherit;
  transition: transform .15s, background .15s;
}
.gr-iconbtn:hover { transform: translateY(-1px); background: rgba(40, 48, 42, .7); }
.gr-iconbtn:active { transform: scale(.95); }
.gr-iconbtn svg { width: 18px; height: 18px; }
.gr-iconbtn:focus-visible, .gr-btn:focus-visible, .gr-seg button:focus-visible, .gr-switch:focus-visible { outline: 2px solid var(--gr-accent); outline-offset: 2px; }

/* ---- toasts ------------------------------------------------------------------------------------- */
.gr-toasts { position: absolute; left: 50%; top: 16px; transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; gap: 8px; width: min(560px, 70vw); transition: top .3s ease; }
.gr-hud.gr-hasbanner .gr-toasts { top: 92px; }
.gr-toast {
  display: flex; align-items: center; gap: 10px; padding: 9px 16px 9px 12px; border-radius: 999px;
  font-weight: 650; font-size: 14px; max-width: 100%;
  animation: gr-toast-in .32s cubic-bezier(.2, .9, .3, 1.2) both;
}
.gr-toast.gr-out { animation: gr-toast-out .35s ease forwards; }
.gr-toast .gr-ico { width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; flex: none; color: #10200c; background: var(--gr-accent); }
.gr-toast .gr-ico svg { width: 13px; height: 13px; stroke-width: 2.6; }
.gr-toast.gr-warn .gr-ico { background: var(--gr-bad); color: #2b0705; }
.gr-toast.gr-info .gr-ico { background: rgba(255,255,255,.85); color: #18201a; }
.gr-toast.gr-best .gr-ico { background: var(--gr-best); color: #2a1f00; }

/* ---- top banner (lap complete / best / wrong way): at the top edge, clear of the road ahead ----- */
.gr-banner { position: absolute; left: 50%; top: 12px; transform: translate(-50%, 0); text-align: center; pointer-events: none; }
.gr-banner-card { display: inline-flex; flex-direction: column; align-items: center; padding: 6px 22px 8px; border-radius: 16px; animation: gr-banner-in .4s cubic-bezier(.2, .9, .25, 1.15) both; }
.gr-banner-card.gr-out { animation: gr-banner-out .4s ease forwards; }
.gr-banner-kicker { font-size: 10.5px; font-weight: 800; letter-spacing: .22em; color: var(--gr-dim); text-transform: uppercase; }
.gr-banner-time { font-size: 32px; font-weight: 800; line-height: 1.05; margin-top: 1px; }
.gr-banner-sub { margin-top: 2px; font-size: 12.5px; font-weight: 800; font-family: var(--gr-num); font-variant-numeric: tabular-nums; }
.gr-banner-card.gr-isbest { border-color: rgba(255, 207, 61, .55); box-shadow: 0 0 0 1px rgba(255,207,61,.25), 0 0 40px -6px rgba(255, 207, 61, .55), var(--gr-shadow); }
.gr-banner-card.gr-isbest .gr-banner-kicker { color: var(--gr-best); }
.gr-banner-card.gr-wrong { background: linear-gradient(160deg, rgba(190, 30, 25, .72), rgba(120, 12, 10, .62)); border-color: rgba(255, 120, 110, .5); }
.gr-banner-card.gr-wrong .gr-banner-time { font-size: 28px; letter-spacing: .14em; animation: gr-pulse .6s ease-in-out infinite; }

/* ---- next-gate pointer (SVG overlay) ------------------------------------------------------------ */
.gr-guide { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; pointer-events: none; }
.gr-guide-shadow { fill: rgba(0, 0, 0, .3); }
.gr-guide-ptr path { fill: #ffd21a; stroke: rgba(40, 30, 0, .55); stroke-width: 1; }
.gr-guide-disc { fill: #ffd21a; stroke: rgba(40, 30, 0, .55); stroke-width: 1; }
.gr-guide-num { font: 900 15px/1 var(--gr-num); fill: #241a00; }
.gr-guide-num.gr-sf { font-size: 10px; letter-spacing: -.02em; transform: translateY(-1.5px); }
.gr-guide-dist { font: 800 12px/1 var(--gr-num); fill: #fff; paint-order: stroke; stroke: rgba(0,0,0,.55); stroke-width: 3px; stroke-linejoin: round; }
.gr-good-t { color: var(--gr-good); }
.gr-bad-t { color: var(--gr-bad); }

/* ---- camera pill -------------------------------------------------------------------------------- */
.gr-campill { position: absolute; left: 50%; bottom: 22px; transform: translate(-50%, 8px); display: flex; align-items: center; gap: 9px; padding: 8px 16px 8px 12px; border-radius: 999px; font-weight: 650; font-size: 14px; opacity: 0; transition: opacity .3s, transform .3s; }
.gr-campill.gr-show { opacity: 1; transform: translate(-50%, 0); }
.gr-campill svg { width: 18px; height: 18px; color: var(--gr-accent); }
.gr-campill kbd { margin-left: 4px; }

.gr-map {
  position: absolute; right: 16px; top: 66px; pointer-events: none;
  width: min(244px, 30vw, calc(32vh * var(--map-ratio))); height: auto;
}
#app .gr-map[hidden] { display: none; }
@media (max-height: 410px) {
  .gr-map { top: auto; bottom: 56px; right: auto; left: 16px; width: min(23vw, calc(26vh * var(--map-ratio))); }
}

/* ---- bottom-left status ------------------------------------------------------------------------- */
.gr-bl { position: absolute; left: 16px; bottom: 16px; display: flex; align-items: center; gap: 6px; }
.gr-chip { display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 10px; border-radius: 999px; font-size: 12px; font-weight: 650; color: var(--gr-dim); }
.gr-chip svg { width: 16px; height: 16px; }
.gr-chip.gr-lit { color: var(--gr-sun); }
.gr-chip.gr-muted svg { color: var(--gr-bad); }
.gr-chip.gr-iconly { width: 30px; padding: 0; justify-content: center; }
.gr-chipbtn { color: var(--gr-text); }
.gr-chipbtn, .gr-chipact { pointer-events: auto; cursor: pointer; font: inherit; text-shadow: inherit; transition: transform .15s, background .15s, color .15s; }
.gr-chipbtn:hover, .gr-chipact:hover { transform: translateY(-1px); background: rgba(40, 48, 42, .7); }
.gr-chipact:hover:not(.gr-lit) { color: var(--gr-text); }
.gr-chipbtn:active, .gr-chipact:active { transform: scale(.95); }
.gr-chipbtn:focus-visible, .gr-chipact:focus-visible { outline: 2px solid var(--gr-accent); outline-offset: 2px; }
.gr-chip kbd { margin-right: 2px; }

/* ---- speedometer -------------------------------------------------------------------------------- */
.gr-speedo { position: absolute; right: 18px; bottom: 16px; width: 178px; height: 160px; }
.gr-speedo .gr-disc { position: absolute; left: 50%; top: 85.4px; width: 164px; height: 164px; transform: translate(-50%, -50%); border-radius: 50%;
  background: radial-gradient(circle at 50% 32%, rgba(36, 44, 39, 0.62), rgba(8, 11, 10, 0.6) 72%);
  -webkit-backdrop-filter: blur(12px) saturate(1.35); backdrop-filter: blur(12px) saturate(1.35);
  border: 1px solid var(--gr-line); box-shadow: var(--gr-shadow), inset 0 1px 0 rgba(255, 255, 255, 0.07); }
.gr-speedo svg.gr-gauge { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; filter: drop-shadow(0 3px 8px rgba(0,0,0,.35)); }
.gr-speedo .gr-readout { position: absolute; left: 0; right: 0; top: 50px; text-align: center; }
.gr-speedo .gr-speed { font-size: 50px; font-weight: 800; line-height: 1; letter-spacing: -0.02em; }
.gr-speedo .gr-unit { margin-top: 3px; font-size: 10.5px; font-weight: 800; letter-spacing: .2em; color: var(--gr-dim); text-transform: uppercase; }
.gr-speedo .gr-gear { position: absolute; left: 50%; bottom: 10px; transform: translateX(-50%); font-size: 11px; font-weight: 900; letter-spacing: .1em; padding: 2px 7px; border-radius: 6px; color: var(--gr-dim); border: 1px solid var(--gr-line); background: rgba(0,0,0,.25); text-shadow: none; }
.gr-speedo .gr-gear.gr-rev { color: #2b0705; background: var(--gr-bad); border-color: transparent; }

/* ---- modals ------------------------------------------------------------------------------------- */
.gr-layer { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: auto; padding: 16px;
  background: radial-gradient(ellipse at center, rgba(6, 10, 8, .38), rgba(4, 6, 5, .66));
  -webkit-backdrop-filter: blur(5px); backdrop-filter: blur(5px); animation: gr-fade-in .25s ease both; }
.gr-layer[hidden] { display: none; }
.gr-card { position: relative; width: min(860px, 94vw); max-height: calc(100vh - 32px); overflow: auto; padding: 20px 26px 18px; border-radius: 22px;
  background: linear-gradient(165deg, rgba(30, 37, 32, .9), rgba(12, 15, 13, .92)); border: 1px solid rgba(255,255,255,.12);
  box-shadow: 0 30px 80px -20px rgba(0,0,0,.7), inset 0 1px 0 rgba(255,255,255,.08); text-shadow: none;
  animation: gr-card-in .35s cubic-bezier(.2, .9, .3, 1.1) both; scrollbar-width: thin; }
.gr-card[hidden] { display: none; }
.gr-card.gr-small { width: min(380px, 94vw); }
.gr-card.gr-medium { width: min(560px, 94vw); }
.gr-card-head { display: flex; align-items: center; gap: 12px; margin-bottom: 6px; }
.gr-card-head .gr-logo { width: 40px; height: 40px; flex: none; }
.gr-card-title { font-size: 26px; font-weight: 850; letter-spacing: -0.01em; }
.gr-card-title small { display: block; font-size: 12px; font-weight: 700; letter-spacing: .16em; text-transform: uppercase; color: var(--gr-accent); margin-bottom: 1px; }
.gr-card-close { position: absolute; right: 14px; top: 14px; width: 34px; height: 34px; border-radius: 50%; border: 0; background: rgba(255,255,255,.08); color: var(--gr-text); cursor: pointer; display: grid; place-items: center; }
.gr-card-close:hover { background: rgba(255,255,255,.16); }
.gr-card-close svg { width: 16px; height: 16px; }
.gr-lead { color: var(--gr-dim); font-size: 14px; line-height: 1.5; margin: 6px 0 14px; max-width: 700px; }
.gr-lead b { color: var(--gr-text); font-weight: 650; }
.gr-cols { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px 26px; }
.gr-sec-title { font-size: 11px; font-weight: 800; letter-spacing: .16em; text-transform: uppercase; color: var(--gr-accent); margin: 0 0 5px; }
.gr-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 3.5px 0; border-bottom: 1px solid rgba(255,255,255,.06); font-size: 13.5px; }
.gr-row:last-child { border-bottom: 0; }
.gr-row .gr-keys { display: flex; gap: 4px; flex: none; }
.gr-row .gr-desc { color: rgba(240,246,236,.86); text-align: right; }
.gr-hud kbd, .gr-kbd {
  display: inline-grid; place-items: center; min-width: 24px; height: 23px; padding: 0 7px; border-radius: 6px;
  font: 700 11.5px/1 var(--gr-font); color: var(--gr-text); text-shadow: none;
  background: linear-gradient(180deg, rgba(255,255,255,.16), rgba(255,255,255,.07));
  border: 1px solid rgba(255,255,255,.2); border-bottom-width: 2px; box-shadow: 0 1px 0 rgba(0,0,0,.35);
}
.gr-pad { margin-top: 14px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,.08); }
.gr-pad-grid { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12.5px; color: rgba(240,246,236,.8); }
.gr-pad-grid span { display: inline-flex; align-items: center; gap: 6px; }
.gr-pad-grid .gr-kbd { border-radius: 999px; min-width: 26px; font-size: 10.5px; }
.gr-tips { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-top: 14px; }
.gr-tip { display: flex; gap: 10px; padding: 9px 11px; border-radius: 13px; background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.07); font-size: 12.5px; line-height: 1.4; color: rgba(240,246,236,.8); }
.gr-tip svg { width: 18px; height: 18px; flex: none; color: var(--gr-accent); margin-top: 1px; }
.gr-tip b { color: var(--gr-text); display: block; font-size: 13px; margin-bottom: 2px; }
.gr-card-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 16px; }
/* the help card's footer stays at the bottom of the (scrolling) card: "Let's drive" is never below the fold */
.gr-card-foot.gr-sticky-foot { position: sticky; bottom: -18px; z-index: 1; margin: 12px -26px -18px; padding: 12px 26px 16px;
  background: linear-gradient(180deg, rgba(14, 17, 15, 0), rgba(14, 17, 15, .96) 16px); border-radius: 0 0 22px 22px; }
.gr-foot-hint { font-size: 12.5px; color: var(--gr-dim); display: flex; align-items: center; gap: 6px; }
.gr-foot-hint.gr-foot-2 { flex-direction: column; align-items: flex-start; gap: 4px; }
.gr-foot-hint.gr-foot-2 > span { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.gr-foot-sub { font-size: 12px; color: var(--gr-dim); }
.gr-foot-sub b { color: var(--gr-text); font-weight: 650; }
.gr-btn {
  pointer-events: auto; display: inline-flex; align-items: center; justify-content: center; gap: 8px; height: 40px; padding: 0 18px;
  border-radius: 12px; border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.08); color: var(--gr-text);
  font: 700 14px/1 var(--gr-font); cursor: pointer; transition: background .15s, transform .12s, border-color .15s; white-space: nowrap;
}
.gr-btn:hover { background: rgba(255,255,255,.15); }
.gr-btn:active { transform: scale(.97); }
.gr-btn svg { width: 17px; height: 17px; }
.gr-btn.gr-primary { background: var(--gr-accent); color: var(--gr-accent-ink); border-color: transparent; box-shadow: 0 8px 22px -8px rgba(185,241,92,.7); }
.gr-btn.gr-primary:hover { background: #cbf77f; }
.gr-btn.gr-danger { background: rgba(255, 97, 89, .16); color: #ffb0aa; border-color: rgba(255, 97, 89, .35); }
.gr-btn.gr-danger:hover { background: rgba(255, 97, 89, .28); }
.gr-btn.gr-danger.gr-solid { background: var(--gr-bad); color: #2b0705; border-color: transparent; }
.gr-menu { display: flex; flex-direction: column; gap: 8px; margin-top: 14px; }
.gr-menu .gr-btn { justify-content: flex-start; height: 44px; }
.gr-menu .gr-btn kbd { margin-left: auto; }
.gr-race-files { display: flex; flex-wrap: wrap; gap: 8px; }
.gr-race-files .gr-btn { padding: 0 12px; text-decoration: none; }
.gr-race-files button { flex: 1; }
.gr-menu .gr-btn.gr-primary kbd { color: var(--gr-accent-ink); background: rgba(0,0,0,.08); border-color: rgba(0,0,0,.18); }
.gr-pause-title { display: flex; align-items: center; gap: 12px; }
.gr-pause-title .gr-pi { width: 42px; height: 42px; border-radius: 13px; display: grid; place-items: center; background: rgba(255,255,255,.08); }
.gr-pause-title .gr-pi svg { width: 20px; height: 20px; }
.gr-set { display: flex; flex-direction: column; margin-top: 10px; }
.gr-carset { margin-top: 6px; padding-top: 4px; border-top: 1px solid rgba(255,255,255,.12); }
.gr-set-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 8.5px 0; border-bottom: 1px solid rgba(255,255,255,.07); }
.gr-set-row:last-child { border-bottom: 0; }
.gr-set-row .gr-set-l { display: flex; flex-direction: column; gap: 2px; font-size: 14px; font-weight: 650; }
.gr-set-row .gr-set-l small { font-size: 12px; font-weight: 500; color: var(--gr-dim); }
.gr-seg { display: inline-flex; padding: 3px; border-radius: 11px; background: rgba(0,0,0,.3); border: 1px solid rgba(255,255,255,.08); }
.gr-seg button { border: 0; background: transparent; color: var(--gr-dim); font: 700 12.5px/1 var(--gr-font); padding: 8px 11px; border-radius: 8px; cursor: pointer; }
.gr-carset .gr-seg { flex-wrap: wrap; }
.gr-carset .gr-seg button { padding-inline: 8px; white-space: nowrap; }
.gr-seg button:hover { color: var(--gr-text); }
.gr-seg button.gr-on { background: var(--gr-accent); color: var(--gr-accent-ink); }
.gr-switch { position: relative; width: 46px; height: 27px; border-radius: 999px; border: 0; background: rgba(255,255,255,.16); cursor: pointer; transition: background .2s; flex: none; }
.gr-switch::after { content: ""; position: absolute; left: 3px; top: 3px; width: 21px; height: 21px; border-radius: 50%; background: #fff; box-shadow: 0 2px 5px rgba(0,0,0,.35); transition: transform .2s cubic-bezier(.3,.9,.4,1.2); }
.gr-switch[aria-checked="true"] { background: var(--gr-accent); }
.gr-switch[aria-checked="true"]::after { transform: translateX(19px); }
/* slider with a value read-out (car setup) */
.gr-slide { display: inline-flex; align-items: center; gap: 10px; }
.gr-slide .gr-range { width: 130px; }
.gr-slide-v { min-width: 58px; text-align: right; font: 700 12.5px/1 var(--gr-font); color: var(--gr-text); font-variant-numeric: tabular-nums; }
.gr-slide-v.gr-wide { min-width: 96px; }
.gr-range:disabled { opacity: .35; }
.gr-range { -webkit-appearance: none; appearance: none; width: 160px; height: 5px; border-radius: 3px; background: rgba(255,255,255,.18); outline: none; cursor: pointer; }
.gr-range::-webkit-slider-thumb { -webkit-appearance: none; width: 18px; height: 18px; border-radius: 50%; background: var(--gr-accent); box-shadow: 0 2px 6px rgba(0,0,0,.4); }
.gr-range::-moz-range-thumb { width: 18px; height: 18px; border: 0; border-radius: 50%; background: var(--gr-accent); }
.gr-confirm-text { color: var(--gr-dim); font-size: 14px; line-height: 1.5; margin: 10px 0 0; }
.gr-confirm-icon { width: 44px; height: 44px; border-radius: 14px; display: grid; place-items: center; background: rgba(255, 97, 89, .16); color: var(--gr-bad); margin-bottom: 12px; }
.gr-confirm-icon svg { width: 22px; height: 22px; }
.gr-btnrow { display: flex; justify-content: flex-end; gap: 10px; margin-top: 22px; }

@keyframes gr-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
@keyframes gr-fade-in { from { opacity: 0; } }
@keyframes gr-card-in { from { opacity: 0; transform: translateY(12px) scale(.98); } }
@keyframes gr-toast-in { from { opacity: 0; transform: translateY(-12px) scale(.96); } }
@keyframes gr-toast-out { to { opacity: 0; transform: translateY(-8px) scale(.97); } }
@keyframes gr-banner-in { from { opacity: 0; transform: translateY(-10px) scale(.9); } }
@keyframes gr-banner-out { to { opacity: 0; transform: translateY(-6px) scale(.97); } }

@media (min-width: 940px) and (min-height: 520px) {
  /* settings: two columns on wide screens (no scrolling at 720p) */
  .gr-card.gr-settings { width: min(900px, 94vw); }
  .gr-settings .gr-set { display: grid; grid-template-columns: 1fr 1fr; column-gap: 34px; }
  .gr-settings .gr-set-row:last-child { border-bottom: 1px solid rgba(255,255,255,.07); }
  .gr-settings .gr-carset .gr-set-row:first-child { grid-column: 1 / -1; }
}
@media (max-height: 700px) {
  /* small laptop windows: tighter help card (the sticky footer keeps "Let's drive" in view) */
  .gr-card { padding-top: 14px; padding-bottom: 12px; }
  .gr-card-foot.gr-sticky-foot { bottom: -12px; margin-bottom: -12px; padding-bottom: 12px; }
  .gr-lead { margin: 4px 0 10px; font-size: 13.5px; line-height: 1.42; }
  .gr-row { padding: 2.5px 0; }
  .gr-tips { margin-top: 10px; }
  .gr-tip { padding: 7px 10px; }
  .gr-pad { margin-top: 10px; padding-top: 9px; }
}
@media (max-width: 760px) {
  .gr-cols, .gr-tips { grid-template-columns: 1fr; }
  .gr-tl { width: 220px; }
  .gr-clock { font-size: 28px; }
  .gr-speedo { transform: scale(.82); transform-origin: right bottom; }
  .gr-bl .gr-chip.gr-hidesmall { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  .gr-hud *, .gr-hud *::before, .gr-hud *::after { animation-duration: .01ms !important; transition-duration: .01ms !important; }
}
`;
