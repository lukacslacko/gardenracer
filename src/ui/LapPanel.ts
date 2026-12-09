// Lap timing panel: track name, lap count, running clock, per-gate delta vs best, gate progress (the last segment is
// the finish line), the next gate's name, the gate the driver skipped and has to go back through (MISSED tag, red
// segment, "Go back" line), last / best, and this session's laps (collapsible list: lap, time, Δ to the best lap,
// went-back / not-counted notes).
// DOM writes only on change; the running clock updates digit text nodes in place. Owner: camera-input-hud.
import type { LapState } from '../core/types';
import { button, esc, h, setClass } from './dom';
import { ClockDisplay, fmtDelta, fmtTime } from './format';
import { ICONS } from './icons';
import { IS_CUSTOM_GARDEN } from '../world/layout';

/** laps kept in the session list */
const HISTORY_ROWS = 6;

interface HistRow {
  /** lap number (0 = not counted) */
  n: number;
  time: number;
  /** the lap was thrown away (crossed the finish with a gate still open) */
  void: boolean;
  /** gate the driver skipped and went back for (-1 = none) / the gate still open for a void lap */
  gate: number;
}

export class LapPanel {
  readonly el: HTMLDivElement;
  private readonly body: HTMLDivElement;
  private readonly noTrack: HTMLDivElement;
  private readonly trackEl: HTMLSpanElement;
  private readonly countEl: HTMLElement;
  private readonly voidEl: HTMLSpanElement;
  private readonly nextEl: HTMLDivElement;
  private readonly nextLabel: HTMLSpanElement;
  private readonly nextName: HTMLElement;
  private readonly clock: ClockDisplay;
  private readonly deltaEl: HTMLSpanElement;
  private readonly gateBar: HTMLDivElement;
  private readonly gateText: HTMLSpanElement;
  private readonly hintEl: HTMLDivElement;
  private readonly gatesRow: HTMLDivElement;
  private readonly lastEl: HTMLSpanElement;
  private readonly bestEl: HTMLSpanElement;
  private readonly histEl: HTMLDivElement;
  private readonly histBtn: HTMLButtonElement;
  private readonly histList: HTMLDivElement;
  private segs: HTMLElement[] = [];

  private hasTrack: boolean | null = null;
  private trackName = '';
  private lapNo = -1;
  private running: boolean | null = null;
  private gateCount = -1;
  private passed = -1;
  private lastLap: number | null | undefined = undefined;
  private bestLap: number | null | undefined = undefined;
  private deltaTimer = 0;
  /** gate skipped in the current lap that the timer is waiting for (-1 = none) */
  private voidGate = -1;
  private nextShown: string | null = null;
  private nextBack = false;
  private readonly hist: HistRow[] = [];
  private histOpen = true;
  private histBest: number | null = null;

  constructor(parent: HTMLElement) {
    this.el = h('div', 'gr-lap gr-panel', undefined, parent);
    this.noTrack = h('div', 'gr-notrack', `${ICONS.flag}<span>No track yet — press <kbd>M</kbd> and draw gates between ${IS_CUSTOM_GARDEN ? 'lamps, the fence and free points' : 'trees, lamps and the fence'}.</span>`, this.el);
    this.body = h('div', '', undefined, this.el);
    const head = h('div', 'gr-lap-head', undefined, this.body);
    this.trackEl = h('span', 'gr-label gr-lap-track', '', head);
    const count = h('span', 'gr-lap-count', '', head);
    this.voidEl = h('span', 'gr-void-tag', 'MISSED', count);
    this.voidEl.style.display = 'none';
    count.appendChild(document.createTextNode('LAP'));
    this.countEl = h('b', 'gr-num', '0', count);
    const main = h('div', 'gr-lap-main', undefined, this.body);
    this.clock = new ClockDisplay('gr-clock gr-num');
    main.appendChild(this.clock.el);
    this.deltaEl = h('span', 'gr-delta', '', main);
    this.gatesRow = h('div', 'gr-gates', undefined, this.body);
    this.gateBar = h('div', 'gr-gatebar', undefined, this.gatesRow);
    this.gateText = h('span', 'gr-gatetext gr-num', '', this.gatesRow);
    this.nextEl = h('div', 'gr-nextgate', undefined, this.body);
    this.nextLabel = h('span', 'gr-label', 'Next', this.nextEl);
    this.nextName = h('b', '', '', this.nextEl);
    this.nextEl.style.display = 'none';
    this.hintEl = h('div', 'gr-hint', 'Drive through the start gate to begin', this.body);
    const times = h('div', 'gr-lap-times', undefined, this.body);
    const last = h('div', '', '<span class="gr-label">Last</span>', times);
    this.lastEl = h('span', 'gr-v gr-num', '-:--.---', last);
    const best = h('div', 'gr-best', '<span class="gr-label">Best</span>', times);
    this.bestEl = h('span', 'gr-v gr-num', '-:--.---', best);
    // this session's laps
    this.histEl = h('div', 'gr-hist', undefined, this.body);
    this.histBtn = button('gr-hist-btn', '', () => this.toggleHistory(), this.histEl, 'Show / hide this session\'s laps');
    this.histList = h('div', 'gr-hist-list', undefined, this.histEl);
    this.histEl.style.display = 'none';
    this.clock.blank();
  }

  /** Show a delta pill (s, negative = faster) or a neutral split time. */
  showDelta(delta: number | null, split?: number): void {
    const el = this.deltaEl;
    if (delta !== null && Number.isFinite(delta)) {
      el.textContent = fmtDelta(delta);
      el.className = `gr-delta gr-show ${delta <= 0 ? 'gr-good' : 'gr-bad'}`;
    } else if (split !== undefined) {
      el.textContent = fmtTime(split, 2);
      el.className = 'gr-delta gr-show gr-neutral';
    } else return;
    this.deltaTimer = 4.5;
  }

  /**
   * Mark the gate the driver skipped (the lap waits for it: drive back through it and the lap still counts; -1 =
   * none). The gate bar shows it red, the lap count gets a MISSED tag.
   */
  setVoid(gate: number): void {
    if (gate === this.voidGate) return;
    this.voidGate = gate;
    this.voidEl.style.display = gate >= 0 ? '' : 'none';
    if (gate >= 0) this.voidEl.title = `Gate ${gate === 0 ? 'S/F' : gate} was skipped: drive back through it`;
    this.passed = -2; // repaint the gate bar
  }

  /** Name of the gate to drive through next (null = hide the line); `back` = it is the skipped gate ("Go back"). */
  setNext(name: string | null, back = false): void {
    if (name === this.nextShown && back === this.nextBack) return;
    this.nextShown = name;
    this.nextBack = back;
    this.nextEl.style.display = name ? '' : 'none';
    setClass(this.nextEl, 'gr-back', back);
    this.nextLabel.textContent = back ? 'Go back' : 'Next';
    if (name) {
      this.nextName.textContent = name;
      this.nextEl.title = name;
    }
  }

  /** A finished lap for the session list (gateBack: gate skipped and taken on the way back, -1 = none). */
  addLap(n: number, time: number, gateBack: number): void {
    this.pushRow({ n, time, void: false, gate: gateBack });
  }

  /** A lap thrown away at the finish line because `gate` was still open. */
  addVoidLap(time: number, gate: number): void {
    this.pushRow({ n: 0, time, void: true, gate });
  }

  /** Forget the session's laps (another track). */
  clearHistory(): void {
    if (this.hist.length === 0) return;
    this.hist.length = 0;
    this.renderHistory();
  }

  update(dt: number, lap: LapState | null): void {
    const has = !!lap && lap.gateCount > 0;
    if (has !== this.hasTrack) {
      this.hasTrack = has;
      this.noTrack.style.display = has ? 'none' : '';
      this.body.style.display = has ? '' : 'none';
    }
    if (this.deltaTimer > 0) {
      this.deltaTimer -= dt;
      if (this.deltaTimer <= 0) setClass(this.deltaEl, 'gr-show', false);
    }
    if (!lap || !has) return;

    if (lap.trackName !== this.trackName) {
      this.trackName = lap.trackName;
      this.trackEl.textContent = lap.trackName || 'Track';
      this.trackEl.title = lap.trackName;
    }
    const lapShown = lap.running ? lap.lap + 1 : lap.lap;
    if (lapShown !== this.lapNo) {
      this.lapNo = lapShown;
      this.countEl.textContent = String(Math.max(lapShown, 0));
    }
    if (lap.running !== this.running) {
      this.running = lap.running;
      setClass(this.clock.el, 'gr-idle', !lap.running);
      this.hintEl.style.display = lap.running ? 'none' : '';
      if (!lap.running) this.clock.blank();
    }
    if (lap.running) this.clock.set(lap.lapTime);

    if (lap.gateCount !== this.gateCount) {
      this.gateCount = lap.gateCount;
      this.gateBar.textContent = '';
      this.segs = [];
      for (let i = 0; i < lap.gateCount; i++) this.segs.push(h('i', '', undefined, this.gateBar));
      this.passed = -1;
    }
    // a lap = gates 1..n-1 then the finish line (gate 0 again): segment k is gate k+1, the last one the finish
    const n = lap.gateCount;
    const passed = lap.running ? (lap.nextGate === 0 ? n - 1 : lap.nextGate - 1) : 0;
    if (passed !== this.passed) {
      this.passed = passed;
      const miss = this.voidGate >= 0 ? (this.voidGate === 0 ? n - 1 : this.voidGate - 1) : -1;
      for (let i = 0; i < this.segs.length; i++) {
        const s = this.segs[i];
        setClass(s, 'gr-on', i < passed && i !== miss);
        setClass(s, 'gr-miss', i === miss);
        setClass(s, 'gr-next', lap.running && i === passed);
        setClass(s, 'gr-fin', i === n - 1);
      }
      this.gateText.textContent = `${passed}/${n}`;
    }
    if (lap.lastLap !== this.lastLap) {
      this.lastLap = lap.lastLap;
      this.lastEl.textContent = fmtTime(lap.lastLap, 3);
    }
    if (lap.bestLap !== this.bestLap) {
      this.bestLap = lap.bestLap;
      this.bestEl.textContent = fmtTime(lap.bestLap, 3);
    }
    if (this.hist.length > 0 && lap.bestLap !== this.histBest) this.renderHistory();
  }

  // ---- session list ------------------------------------------------------------------------------

  private pushRow(r: HistRow): void {
    this.hist.push(r);
    if (this.hist.length > 40) this.hist.shift();
    this.renderHistory();
  }

  private toggleHistory(): void {
    this.histOpen = !this.histOpen;
    this.renderHistory();
  }

  /** Rebuild the list (on a lap, a new best or a toggle only). Deltas are to the best lap on record. */
  private renderHistory(): void {
    const rows = this.hist;
    this.histEl.style.display = rows.length > 0 ? '' : 'none';
    const best = this.bestLap ?? null;
    this.histBest = best;
    let counted = 0;
    for (const r of rows) if (!r.void) counted++;
    this.histBtn.innerHTML = `<span class="gr-label">Session · ${counted} ${counted === 1 ? 'lap' : 'laps'}</span><span class="gr-hist-chev${this.histOpen ? ' gr-open' : ''}">›</span>`;
    setClass(this.histEl, 'gr-open', this.histOpen);
    if (!this.histOpen) {
      this.histList.textContent = '';
      return;
    }
    let html = '';
    for (let i = rows.length - 1; i >= 0 && i >= rows.length - HISTORY_ROWS; i--) {
      const r = rows[i];
      const gate = r.gate === 0 ? 'S/F' : String(r.gate);
      if (r.void) {
        html += `<div class="gr-hist-row gr-hist-void"><span class="gr-hist-n">–</span><span class="gr-hist-t gr-num">${fmtTime(r.time, 3)}</span><span class="gr-hist-d">not counted · gate ${esc(gate)}</span></div>`;
        continue;
      }
      const isBest = best !== null && Math.abs(r.time - best) < 1e-6;
      const d = best !== null && !isBest ? `<span class="gr-hist-d gr-num ${r.time - best <= 0 ? 'gr-good-t' : ''}">${fmtDelta(r.time - best)}</span>` : `<span class="gr-hist-d gr-hist-star">${isBest ? 'best' : ''}</span>`;
      const note = r.gate >= 0 ? `<span class="gr-hist-note" title="Skipped gate ${esc(gate)} and went back for it">↩${esc(gate)}</span>` : '';
      html += `<div class="gr-hist-row${isBest ? ' gr-hist-best' : ''}"><span class="gr-hist-n gr-num">${r.n}</span><span class="gr-hist-t gr-num">${fmtTime(r.time, 3)}</span>${note}${d}</div>`;
    }
    this.histList.innerHTML = html;
  }
}
