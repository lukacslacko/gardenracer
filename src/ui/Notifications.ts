// Toast stack (top centre) and the compact top banner (lap complete / new best / wrong way). The banner sits at the
// top edge, clear of the road ahead, and pushes the toasts down while it shows. Owner: camera-input-hud.
import { h, esc } from './dom';
import { fmtDelta, fmtTime } from './format';
import { ICONS } from './icons';

export type ToastKind = 'info' | 'good' | 'warn' | 'best';

interface Toast {
  el: HTMLDivElement;
  text: string;
  left: number;
  out: boolean;
}

const MAX_TOASTS = 3; // (4 would reach the centre banner at 720 px)

export class Toasts {
  readonly el: HTMLDivElement;
  private readonly items: Toast[] = [];

  constructor(parent: HTMLElement) {
    this.el = h('div', 'gr-toasts', undefined, parent);
  }

  show(text: string, kind: ToastKind = 'info', duration = 2.8): void {
    // refresh an identical visible toast instead of stacking duplicates
    for (const t of this.items) {
      if (!t.out && t.text === text) {
        t.left = Math.max(t.left, duration);
        return;
      }
    }
    const icon = kind === 'warn' ? ICONS.warn : kind === 'best' ? ICONS.trophy : kind === 'good' ? ICONS.check : ICONS.info;
    const el = h('div', `gr-toast gr-panel gr-${kind}`, `<span class="gr-ico">${icon}</span><span>${esc(text)}</span>`);
    el.setAttribute('role', 'status');
    this.el.appendChild(el);
    this.items.push({ el, text, left: duration, out: false });
    let live = 0;
    for (const t of this.items) if (!t.out) live++;
    for (let i = 0; i < this.items.length && live > MAX_TOASTS; i++) {
      if (!this.items[i].out) {
        this.dismiss(this.items[i]);
        live--;
      }
    }
  }

  private dismiss(t: Toast): void {
    t.out = true;
    t.left = 0.36;
    t.el.classList.add('gr-out');
  }

  update(dt: number): void {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const t = this.items[i];
      t.left -= dt;
      if (t.left > 0) continue;
      if (!t.out) this.dismiss(t);
      else {
        t.el.remove();
        this.items.splice(i, 1);
      }
    }
  }
}

export class Banner {
  readonly el: HTMLDivElement;
  private card: HTMLDivElement | null = null;
  private left = 0;
  private out = false;

  constructor(parent: HTMLElement) {
    this.el = h('div', 'gr-banner', undefined, parent);
  }

  private open(cls: string, html: string, duration: number): void {
    this.el.textContent = '';
    this.card = h('div', `gr-banner-card gr-panel ${cls}`, html, this.el);
    this.left = duration;
    this.out = false;
    this.el.parentElement?.classList.add('gr-hasbanner');
  }

  /** Lap complete. Short laps get a short banner (it should never cover the approach to the next gates for long). */
  lap(lapNo: number, time: number, delta: number | null, best: boolean): void {
    const kicker = best ? 'New best lap' : `Lap ${lapNo}`;
    const sub =
      delta === null || !Number.isFinite(delta)
        ? best
          ? '<div class="gr-banner-sub">First timed lap</div>'
          : ''
        : `<div class="gr-banner-sub ${delta <= 0 ? 'gr-good-t' : 'gr-bad-t'}">${fmtDelta(delta)} vs best</div>`;
    this.open(
      best ? 'gr-isbest' : '',
      `<div class="gr-banner-kicker">${esc(kicker)}</div><div class="gr-banner-time gr-num">${fmtTime(time, 3)}</div>${sub}`,
      Math.min(best ? 2.4 : 1.8, Math.max(1.2, 0.35 * time)),
    );
  }

  wrongWay(): void {
    this.open('gr-wrong', '<div class="gr-banner-kicker" style="color:#ffd9d6">Turn around</div><div class="gr-banner-time">WRONG WAY</div>', 2.2);
  }

  update(dt: number): void {
    if (!this.card) return;
    this.left -= dt;
    if (this.left > 0) return;
    if (!this.out) {
      this.out = true;
      this.left = 0.42;
      this.card.classList.add('gr-out');
      this.el.parentElement?.classList.remove('gr-hasbanner');
    } else {
      this.card.remove();
      this.card = null;
    }
  }
}
