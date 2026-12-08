// Time / number formatting for the HUD, incl. an allocation-free per-digit display for values that change every
// frame (lap clock, speed). Owner: camera-input-hud.

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** m:ss.cc (decimals = 2) or m:ss.mmm (decimals = 3). Allocates — use for values that change rarely. */
export function fmtTime(sec: number | null | undefined, decimals = 3): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return decimals === 3 ? '-:--.---' : '-:--.--';
  const scale = decimals === 3 ? 1000 : 100;
  const total = Math.round(Math.max(0, sec) * scale);
  const frac = total % scale;
  const s = Math.floor(total / scale);
  const m = Math.floor(s / 60);
  const ss = s % 60;
  return `${m}:${ss < 10 ? '0' : ''}${ss}.${String(frac).padStart(decimals, '0')}`;
}

/** +0.234 / −0.234 (true minus sign). */
export function fmtDelta(d: number): string {
  const sign = d < 0 ? '−' : '+';
  return `${sign}${Math.abs(d).toFixed(Math.abs(d) < 10 ? 3 : 2)}`;
}

/** Fixed-layout clock m:ss.cc built from one text node per character; set() only touches changed digits. */
export class ClockDisplay {
  readonly el: HTMLSpanElement;
  private readonly nodes: Text[] = [];
  private readonly vals: number[] = [];
  private blankState = -1;

  constructor(className = '') {
    this.el = document.createElement('span');
    this.el.className = className;
    // slots: m1 m0 : s1 s0 . c1 c0
    const layout = ['d', 'd', ':', 'd', 'd', '.', 'd', 'd'];
    for (const t of layout) {
      const span = document.createElement('span');
      if (t !== 'd') span.className = 'gr-sep';
      const node = document.createTextNode(t === 'd' ? '0' : t);
      span.appendChild(node);
      this.el.appendChild(span);
      if (t === 'd') {
        this.nodes.push(node);
        this.vals.push(0);
      }
    }
  }

  /** Idle display (no lap running): 0:00.00 (style it dim via CSS). */
  blank(): void {
    if (this.blankState === 1) return;
    this.set(0);
    this.blankState = 1;
  }

  set(sec: number): void {
    this.blankState = 0;
    const cs = Math.floor(Math.max(0, Math.min(sec, 5999.99)) * 100);
    const c = cs % 100;
    const s = Math.floor(cs / 100) % 60;
    const m = Math.floor(cs / 6000);
    this.put(0, m >= 10 ? Math.floor(m / 10) : -2);
    this.put(1, m % 10);
    this.put(2, Math.floor(s / 10));
    this.put(3, s % 10);
    this.put(4, Math.floor(c / 10));
    this.put(5, c % 10);
  }

  private put(i: number, d: number): void {
    if (this.vals[i] === d) return;
    this.vals[i] = d;
    this.nodes[i].data = d < 0 ? '' : DIGITS[d];
  }
}

/** Integer display (0..999) without allocations. */
export class IntDisplay {
  readonly node: Text;
  private value = -1;
  private static readonly CACHE: string[] = Array.from({ length: 1000 }, (_, i) => String(i));

  constructor(parent: HTMLElement) {
    this.node = document.createTextNode('0');
    parent.appendChild(this.node);
  }

  set(v: number): void {
    const n = Math.max(0, Math.min(999, Math.round(v)));
    if (n === this.value) return;
    this.value = n;
    this.node.data = IntDisplay.CACHE[n];
  }
}
