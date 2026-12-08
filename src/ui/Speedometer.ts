// Arc speedometer (SVG) with an allocation-free per-frame update path. Owner: camera-input-hud.
import { h } from './dom';
import { IntDisplay } from './format';

const CX = 100;
const CY = 96;
const R = 80;
const A0 = 150; // start angle (deg, clockwise from +x, SVG y-down)
const SWEEP = 240;
const ARC_LEN = (R * SWEEP * Math.PI) / 180;
const STEPS = 240; // quantisation of the arc fill

const pt = (deg: number, r: number): [number, number] => {
  const a = (deg * Math.PI) / 180;
  return [CX + r * Math.cos(a), CY + r * Math.sin(a)];
};

const NS = 'http://www.w3.org/2000/svg';

export class Speedometer {
  readonly el: HTMLDivElement;
  private readonly fill: SVGPathElement;
  private readonly tip: SVGGElement;
  private readonly ticks: SVGGElement;
  private readonly num: IntDisplay;
  private readonly unitEl: HTMLDivElement;
  private readonly gearEl: HTMLDivElement;
  private readonly offsets: string[] = [];
  private readonly rotations: string[] = [];
  private q = -1;
  private rev = false;
  private units: 'kmh' | 'mph' | '' = '';
  private max = 80;

  constructor(parent: HTMLElement) {
    this.el = h('div', 'gr-speedo', undefined, parent);
    const [sx, sy] = pt(A0, R);
    const [ex, ey] = pt(A0 + SWEEP, R);
    const arc = `M ${sx.toFixed(2)} ${sy.toFixed(2)} A ${R} ${R} 0 1 1 ${ex.toFixed(2)} ${ey.toFixed(2)}`;
    const [tx, ty] = pt(A0, R);
    this.el.innerHTML = `
      <svg class="gr-gauge" viewBox="0 0 200 180">
        <defs>
          <linearGradient id="gr-speed-grad" x1="20" y1="0" x2="180" y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0" stop-color="#9ef06a"/><stop offset="0.55" stop-color="#ffe14d"/><stop offset="1" stop-color="#ff6b3d"/>
          </linearGradient>
          <radialGradient id="gr-speed-bg" cx="50%" cy="54%" r="50%">
            <stop offset="0.55" stop-color="rgba(8,11,10,0.5)"/><stop offset="1" stop-color="rgba(8,11,10,0)"/>
          </radialGradient>
        </defs>
        <circle cx="${CX}" cy="${CY}" r="${R + 14}" fill="url(#gr-speed-bg)"/>
        <path d="${arc}" fill="none" stroke="rgba(255,255,255,0.16)" stroke-width="9" stroke-linecap="round"/>
        <g class="gr-ticks"></g>
        <path class="gr-fill" d="${arc}" fill="none" stroke="url(#gr-speed-grad)" stroke-width="9" stroke-linecap="round"
          stroke-dasharray="${ARC_LEN.toFixed(2)} ${(ARC_LEN + 10).toFixed(2)}" stroke-dashoffset="${ARC_LEN.toFixed(2)}"/>
        <g class="gr-tip"><circle cx="${tx.toFixed(2)}" cy="${ty.toFixed(2)}" r="6.5" fill="#fff"/>
          <circle cx="${tx.toFixed(2)}" cy="${ty.toFixed(2)}" r="11" fill="rgba(255,255,255,0.22)"/></g>
      </svg>`;
    this.fill = this.el.querySelector('.gr-fill') as SVGPathElement;
    this.tip = this.el.querySelector('.gr-tip') as SVGGElement;
    this.ticks = this.el.querySelector('.gr-ticks') as SVGGElement;
    const readout = h('div', 'gr-readout', undefined, this.el);
    const sp = h('div', 'gr-speed gr-num', undefined, readout);
    this.num = new IntDisplay(sp);
    this.unitEl = h('div', 'gr-unit', 'km/h', readout);
    this.gearEl = h('div', 'gr-gear', 'REV', this.el);
    this.gearEl.style.display = 'none';
    for (let i = 0; i <= STEPS; i++) {
      const f = i / STEPS;
      this.offsets.push((ARC_LEN * (1 - f)).toFixed(2));
      this.rotations.push(`rotate(${(SWEEP * f).toFixed(2)} ${CX} ${CY})`);
    }
    this.setUnits('kmh');
  }

  private setUnits(u: 'kmh' | 'mph'): void {
    if (u === this.units) return;
    this.units = u;
    this.max = u === 'kmh' ? 80 : 50;
    this.unitEl.textContent = u === 'kmh' ? 'km/h' : 'mph';
    const major = u === 'kmh' ? 20 : 10;
    const minor = u === 'kmh' ? 5 : 2.5;
    while (this.ticks.firstChild) this.ticks.removeChild(this.ticks.firstChild);
    for (let v = 0; v <= this.max + 1e-6; v += minor) {
      const isMajor = Math.abs(v / major - Math.round(v / major)) < 1e-6;
      const deg = A0 + (SWEEP * v) / this.max;
      const [x0, y0] = pt(deg, R - 9);
      const [x1, y1] = pt(deg, R - (isMajor ? 17 : 13));
      const line = document.createElementNS(NS, 'line');
      line.setAttribute('x1', x0.toFixed(2));
      line.setAttribute('y1', y0.toFixed(2));
      line.setAttribute('x2', x1.toFixed(2));
      line.setAttribute('y2', y1.toFixed(2));
      line.setAttribute('stroke', isMajor ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.3)');
      line.setAttribute('stroke-width', isMajor ? '2' : '1.3');
      line.setAttribute('stroke-linecap', 'round');
      this.ticks.appendChild(line);
      if (isMajor) {
        const [lx, ly] = pt(deg, R - 28);
        const t = document.createElementNS(NS, 'text');
        t.setAttribute('x', lx.toFixed(2));
        t.setAttribute('y', (ly + 3.5).toFixed(2));
        t.setAttribute('text-anchor', 'middle');
        t.setAttribute('fill', 'rgba(255,255,255,0.55)');
        t.setAttribute('font-size', '10');
        t.setAttribute('font-weight', '700');
        t.setAttribute('font-family', 'ui-sans-serif, system-ui, -apple-system, sans-serif');
        t.textContent = String(v);
        this.ticks.appendChild(t);
      }
    }
    this.q = -1;
  }

  /** speed in m/s (signed forward speed) */
  set(speed: number, units: 'kmh' | 'mph'): void {
    this.setUnits(units);
    const v = Math.abs(speed) * (units === 'kmh' ? 3.6 : 2.23694);
    this.num.set(v);
    const q = Math.round(Math.min(1, v / this.max) * STEPS);
    if (q !== this.q) {
      this.q = q;
      this.fill.setAttribute('stroke-dashoffset', this.offsets[q]);
      this.tip.setAttribute('transform', this.rotations[q]);
    }
    const rev = speed < -0.35;
    if (rev !== this.rev) {
      this.rev = rev;
      this.gearEl.style.display = rev ? '' : 'none';
      this.gearEl.classList.toggle('gr-rev', rev);
    }
  }
}
