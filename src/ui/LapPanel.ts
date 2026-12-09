// Lap timing panel: track name, lap count, running clock, per-gate delta vs best, gate progress (the last segment is
// the finish line), the next gate's name, a VOID state once a gate was missed, last / best.
// DOM writes only on change; the running clock updates digit text nodes in place. Owner: camera-input-hud.
import type { LapState } from '../core/types';
import { h, setClass } from './dom';
import { ClockDisplay, fmtDelta, fmtTime } from './format';
import { ICONS } from './icons';

export class LapPanel {
  readonly el: HTMLDivElement;
  private readonly body: HTMLDivElement;
  private readonly noTrack: HTMLDivElement;
  private readonly trackEl: HTMLSpanElement;
  private readonly countEl: HTMLElement;
  private readonly voidEl: HTMLSpanElement;
  private readonly nextEl: HTMLDivElement;
  private readonly nextName: HTMLElement;
  private readonly clock: ClockDisplay;
  private readonly deltaEl: HTMLSpanElement;
  private readonly gateBar: HTMLDivElement;
  private readonly gateText: HTMLSpanElement;
  private readonly hintEl: HTMLDivElement;
  private readonly gatesRow: HTMLDivElement;
  private readonly lastEl: HTMLSpanElement;
  private readonly bestEl: HTMLSpanElement;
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
  /** gate missed in the current lap (-1 = lap valid) */
  private voidGate = -1;
  private nextShown: string | null = null;

  constructor(parent: HTMLElement) {
    this.el = h('div', 'gr-lap gr-panel', undefined, parent);
    this.noTrack = h('div', 'gr-notrack', `${ICONS.flag}<span>No track yet — press <kbd>M</kbd> and draw gates between trees, lamps and the fence.</span>`, this.el);
    this.body = h('div', '', undefined, this.el);
    const head = h('div', 'gr-lap-head', undefined, this.body);
    this.trackEl = h('span', 'gr-label gr-lap-track', '', head);
    const count = h('span', 'gr-lap-count', '', head);
    this.voidEl = h('span', 'gr-void-tag', 'VOID', count);
    this.voidEl.title = 'A gate was missed: this lap will not count';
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
    this.nextEl = h('div', 'gr-nextgate', '<span class="gr-label">Next</span>', this.body);
    this.nextName = h('b', '', '', this.nextEl);
    this.nextEl.style.display = 'none';
    this.hintEl = h('div', 'gr-hint', 'Drive through the start gate to begin', this.body);
    const times = h('div', 'gr-lap-times', undefined, this.body);
    const last = h('div', '', '<span class="gr-label">Last</span>', times);
    this.lastEl = h('span', 'gr-v gr-num', '-:--.---', last);
    const best = h('div', 'gr-best', '<span class="gr-label">Best</span>', times);
    this.bestEl = h('span', 'gr-v gr-num', '-:--.---', best);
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

  /** Mark the running lap void (a gate was missed; -1 = valid again). */
  setVoid(gate: number): void {
    if (gate === this.voidGate) return;
    this.voidGate = gate;
    this.voidEl.style.display = gate >= 0 ? '' : 'none';
    setClass(this.clock.el, 'gr-void', gate >= 0);
    this.passed = -2; // repaint the gate bar
  }

  /** Name of the gate to drive through next (null = hide the line). */
  setNext(name: string | null): void {
    if (name === this.nextShown) return;
    this.nextShown = name;
    this.nextEl.style.display = name ? '' : 'none';
    if (name) {
      this.nextName.textContent = name;
      this.nextEl.title = name;
    }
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
  }
}
