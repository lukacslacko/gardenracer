// Track planner: a full-screen overlay with a top-down map of the live garden (ruts and worn lines included) on
// which the player draws gates between obstacles, plus track management (new / duplicate / delete / rename /
// import / export / activate). Owner: track agent.
//
// Keys while open: M / Esc close · Enter race this track (activate + close) · V select · G add gate · F flip ·
// Shift+F either-way · Del delete · Ctrl+Z / Ctrl+Shift+Z undo/redo · [ ] previous/next gate · 0 fit · +/- zoom ·
// L labels · Alt = free point (no snapping) · Space/right/middle drag = pan · wheel = zoom.
// Mouse: Add tool = click-click (or press-drag-release) between two anchors; Select tool = click a gate, drag its
// ends to re-anchor, double-click flips it, drag empty map to pan. Gate list: drag to reorder, per-row actions.
// The game keeps running (and rendering) underneath — autopilot demos keep driving and the car marker / ruts update
// live; Game disables driving input through onOpenChange. Edits are saved immediately; edits of the active track are
// pushed to the game at once via onTrackChanged (LapTimer + GateMarkers rebuild, the running lap restarts).
// Programmatic hooks for tests/tools: open/close/toggle, selectTrack(id), addGateAt(ax,az,bx,bz), activate().
import { downloadJSON } from '../core/download';
import { WORLD } from '../core/config';
import { bus } from '../core/events';
import type { GateEndpoint, TrackDef } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { GARDEN_GATE, MAP_OBSTACLES, OBSTACLE_BY_ID, type Obstacle } from '../world/layout';
import { EDITOR_CSS, ICONS } from './editorStyles';
import { GroundMap } from './GroundMap';
import {
  COLORS, drawBoard, drawCar, drawGate, drawObstacleRing, drawObstacles, drawRoute, routeSpline, toSX, toSY, toWX, toWZ,
  type MapView,
} from './mapDraw';
import { clearRecord, decodeGhost, getRecord } from './records';
import {
  clampToGarden, cloneTrack, FENCE_ANCHOR, FENCE_INSET, gapClass, gateLabel, gateName, gateOpening, inferDir, obstacleSurfaceDist, projectToFence,
  refreshAutoDirs, snapPoint, validateTrack, type GateOpening, type SnapResult, type TrackGate, type TrackIssue,
} from './trackGeom';
import type { TrackStore } from './TrackStore';

type Tool = 'select' | 'add';
type Hover =
  | { kind: 'none' }
  | { kind: 'end'; gate: number; end: 'a' | 'b' }
  | { kind: 'gate'; gate: number }
  | { kind: 'obstacle'; o: Obstacle }
  | { kind: 'fence'; gardenGate: boolean };
type Drag =
  | { kind: 'pan'; sx: number; sy: number; cx: number; cz: number; moved: boolean; clickGate: number }
  | { kind: 'end'; gate: number; end: 'a' | 'b'; before: string; moved: boolean; sx: number; sy: number }
  | { kind: 'create'; sx: number; sy: number; moved: boolean };

const KIND_LABEL: Record<string, string> = { tree: 'tree', bush: 'bush (soft)', lamp: 'garden lamp', rock: 'rock', shed: 'shed' };
const MAX_UNDO = 100;
/** same cap as sanitizeTrack / GateMarkers (pennant numbers 0..63) */
const MAX_GATES = 64;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
const fmtTime = (t: number | null | undefined) => {
  if (t === null || t === undefined || !Number.isFinite(t)) return '—';
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return m > 0 ? `${m}:${s.toFixed(3).padStart(6, '0')}` : `${s.toFixed(3)}`;
};
const fmtM = (m: number) => (m < 10 ? `${m.toFixed(2)} m` : `${m.toFixed(1)} m`);
/** Colour class of a gate row's gap: red when blocked / far too wide (or the gate has an error), amber tight / wide. */
const gapCss = (lv: 'ok' | 'warn' | 'error' | undefined, width: number): string => {
  const gc = gapClass(width);
  if (lv === 'error' || gc === 'blocked' || gc === 'toowide') return 'bad';
  return gc === 'tight' || gc === 'wide' ? 'warn' : '';
};
/** Gap text colour in the map tooltip (light background). */
const GAP_TIP_COLOR = { blocked: '#c0271b', toowide: '#c0271b', wide: '#a35d00', tight: '#a35d00', ok: '#2f6d3a' } as const;

let cssInjected = false;

/** Bit mask of the garden sides (W 1, E 2, N 4, S 8) whose inner fence face the point lies on. */
function fenceSides(p: { x: number; z: number }): number {
  const e = 0.02;
  let m = 0;
  if (Math.abs(p.x - (WORLD.minX + FENCE_INSET)) < e) m |= 1;
  if (Math.abs(p.x - (WORLD.maxX - FENCE_INSET)) < e) m |= 2;
  if (Math.abs(p.z - (WORLD.minZ + FENCE_INSET)) < e) m |= 4;
  if (Math.abs(p.z - (WORLD.maxZ - FENCE_INSET)) < e) m |= 8;
  return m;
}

/** Both gate ends on the same side of the fence: the gate lies along the boards and cannot be driven through. */
const sameFenceSide = (a: { x: number; z: number }, b: { x: number; z: number }) => (fenceSides(a) & fenceSides(b)) !== 0;

export class TrackEditor {
  isOpen = false;
  /** called when the user activates / edits the active track */
  onTrackChanged: ((t: TrackDef | null) => void) | null = null;
  /** called when the editor opens/closes (Game disables driving input while open) */
  onOpenChange: ((open: boolean) => void) | null = null;

  // DOM
  private root: HTMLDivElement | null = null;
  private canvas!: HTMLCanvasElement;
  private ctx!: CanvasRenderingContext2D;
  private mapEl!: HTMLDivElement;
  private nameInput!: HTMLInputElement;
  private chipsEl!: HTMLDivElement;
  private trackListEl!: HTMLDivElement;
  private gateListEl!: HTMLDivElement;
  private gateCountEl!: HTMLSpanElement;
  private statsEl!: HTMLDivElement;
  private hintEl!: HTMLDivElement;
  private tipEl!: HTMLDivElement;
  private toastEl!: HTMLDivElement;
  private zoomEl!: HTMLDivElement;
  private modalBg!: HTMLDivElement;
  private modalEl!: HTMLDivElement;
  private toolBtns: Record<string, HTMLButtonElement> = {};
  private activateBtn!: HTMLButtonElement;
  private leftFoot!: HTMLDivElement;

  // map
  private map: GroundMap | null = null;
  private readonly view: MapView = { scale: 30, cx: 0, cz: 0, w: 800, h: 600 };
  private fitScale = 30;
  private dpr = 1;
  private staticLayer: HTMLCanvasElement | null = null;
  /** view + image version the cached static layer was drawn for (NaN = invalid) */
  private readonly staticKey = new Float64Array([NaN, 0, 0, 0, 0, 0, 0]);
  private mapImageVersion = 0;
  private labels = false;

  // track being edited (working copy; the store holds the saved version)
  private track: TrackDef | null = null;
  private openings: GateOpening[] = [];
  private issues: TrackIssue[] = [];
  private levels: Array<'ok' | 'warn' | 'error'> = [];
  private readonly route: number[] = [];
  /** best-lap racing line (x,z pairs) from the stored ghost, or null */
  private bestLine: Float32Array | null = null;
  private bestLineFor = '';
  private routeLen = 0;
  private sel = -1;
  private tool: Tool = 'select';
  private pending: SnapResult | null = null;
  private hover: Hover = { kind: 'none' };
  private drag: Drag | null = null;
  private readonly snap: SnapResult = { x: 0, z: 0 };
  /** the last snapAt() landed on the excluded object (the other end's anchor) and fell back to a free point */
  private snapExcluded = false;
  /** a track made with "New" that has no gates yet: dropped again if the player leaves it empty */
  private draftId: string | null = null;
  private readonly cursor = { sx: 0, sy: 0, x: 0, z: 0, inside: false };
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private altDown = false;
  private spaceDown = false;
  private dropIndex = -1;
  private dragRow = -1;

  // live
  private readonly car = { x: 0, z: 0, yaw: 0, valid: false };
  private time = 0;
  private refreshT = 0;
  private lastGroundVersion = -1;
  private liveNext = -1;
  private toastTimer = 0;
  private modalKind: 'none' | 'import' | 'export' | 'confirm' = 'none';
  /** the input event (if any) during which the planner was opened: never handled again as a planner shortcut */
  private openEvent: Event | null = null;
  private confirmAction: (() => void) | null = null;

  constructor(private readonly container: HTMLElement, private readonly ground: GroundSim, private readonly store: TrackStore) {
    window.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('keyup', this.onKeyUp, true);
    window.addEventListener('blur', () => {
      this.altDown = false;
      this.spaceDown = false;
    });
    bus.on('lap', (e) => {
      if (e.type === 'start' || e.type === 'lap') this.liveNext = this.track && this.track.gates.length > 1 ? 1 : 0;
      else if (e.type === 'gate') this.liveNext = this.track ? (e.gate + 1) % Math.max(1, this.track.gates.length) : -1;
      else if (e.type === 'reset') this.liveNext = 0;
    });
    bus.on('trackChanged', () => {
      this.liveNext = 0;
      if (this.isOpen) this.renderPanels();
    });
    bus.on('carReset', () => {
      this.liveNext = 0;
    });
    // new best laps (set while the planner is open over a running autopilot) refresh list, stats and best line
    store.onChange(() => {
      if (!this.isOpen || !this.root) return;
      this.loadBestLine();
      this.renderTrackList();
      this.renderStats();
    });
  }

  // ---- public API ----------------------------------------------------------------------------------

  open(): void {
    if (this.isOpen) return;
    // window.event: the key press that made the game open us must not immediately close us again
    this.openEvent = (window as unknown as { event?: Event }).event ?? null;
    this.ensureDom();
    if (!this.map) this.map = new GroundMap(this.ground);
    this.map.requestRefresh();
    this.map.step(8);
    this.mapImageVersion++;
    this.lastGroundVersion = this.ground.version;
    const want = this.track ? this.store.get(this.track.id) : null;
    this.loadTrack(want ? want.id : this.store.activeId ?? this.store.list()[0]?.id ?? null);
    this.isOpen = true;
    this.root!.style.display = 'grid';
    this.layout();
    // next frame: fade in
    requestAnimationFrame(() => this.root?.classList.add('tp-open'));
    this.onOpenChange?.(true);
    this.draw();
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.pending = null;
    this.drag = null;
    this.closeModal();
    // an empty "New" track is dropped (open() then falls back to the active track)
    this.discardDraft();
    if (this.root) {
      this.root.classList.remove('tp-open');
      this.root.style.display = 'none';
    }
    const ae = document.activeElement as HTMLElement | null;
    if (ae && this.root?.contains(ae)) ae.blur();
    this.onOpenChange?.(false);
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  /** live car marker on the map */
  setCar(x: number, z: number, yaw: number): void {
    this.car.x = x;
    this.car.z = z;
    this.car.yaw = yaw;
    this.car.valid = Number.isFinite(x) && Number.isFinite(z) && Number.isFinite(yaw);
  }

  update(dt: number): void {
    if (!this.isOpen || !this.map) return;
    this.time += dt;
    if (this.map.step(this.map.isBuilt ? 4 : 9)) this.mapImageVersion++;
    // keep the map live around the car (ruts appear as it drives)
    this.refreshT -= dt;
    if (this.refreshT <= 0) {
      this.refreshT = 0.3;
      if (this.ground.version !== this.lastGroundVersion && this.car.valid) {
        this.lastGroundVersion = this.ground.version;
        this.map.refreshArea(this.car.x - 1.6, this.car.z - 1.6, this.car.x + 1.6, this.car.z + 1.6);
        this.mapImageVersion++;
      }
    }
    if (this.toastTimer > 0) {
      this.toastTimer -= dt;
      if (this.toastTimer <= 0) this.toastEl.classList.remove('show');
    }
    this.draw();
  }

  /** Start drawing the first gate, reusing the same draft handling as the New button. */
  newTrack(): void {
    const n = this.store.create('My track');
    this.loadTrack(n.id);
    this.draftId = n.id;
    this.setTool('add');
    this.toast('Draw the start/finish line between two points');
  }

  /** Track currently shown in the planner (working copy). */
  get editingTrack(): TrackDef | null {
    return this.track;
  }

  /** Select a track for editing by id. */
  selectTrack(id: string): void {
    this.loadTrack(id);
  }

  /**
   * Programmatic gate creation (tests / tools): endpoints in world metres, snapped like a click unless
   * `snap` is false. Inserted after the selected gate (or appended). Returns the new gate index or -1.
   */
  addGateAt(ax: number, az: number, bx: number, bz: number, snap = true): number {
    if (!this.track) return -1;
    const a = this.snapAt(ax, az, !snap, null, { x: 0, z: 0 });
    const pa: SnapResult = { x: a.x, z: a.z, anchor: a.anchor, obstacle: a.obstacle };
    this.pending = pa;
    const b = this.snapAt(bx, bz, !snap, pa.anchor ?? null, { x: 0, z: 0 });
    return this.finishGate(b);
  }

  /**
   * Make the edited track the active (raced) one; with `closeAfter` the planner closes so the player can drive
   * straight away. Returns false if the track is not raceable (fewer than 2 gates).
   */
  activate(closeAfter = false): boolean {
    const t = this.track;
    if (!t) return false;
    if (t.gates.length < 2) {
      this.toast('A track needs at least two gates to race', true);
      return false;
    }
    this.store.activeId = t.id;
    this.pushActive();
    bus.emit('notify', { text: `Track: ${t.name}`, kind: 'good' });
    if (closeAfter) {
      this.close();
      return true;
    }
    this.toast(`Racing on “${t.name}” — close the map to drive`);
    this.renderPanels();
    return true;
  }

  // ---- track loading / committing -----------------------------------------------------------------------

  private loadTrack(id: string | null): void {
    if (this.draftId && this.draftId !== id) this.discardDraft();
    const src = id ? this.store.get(id) : null;
    this.track = src ? cloneTrack(src) : null;
    this.sel = -1;
    this.pending = null;
    this.undoStack = [];
    this.redoStack = [];
    this.recompute();
    this.loadBestLine();
    if (this.root) this.renderPanels();
  }

  /** A track made with "New" and left without gates (and unnamed) is not kept: no pile of empty "My track N". */
  private discardDraft(): void {
    const id = this.draftId;
    this.draftId = null;
    if (!id) return;
    const t = this.store.get(id);
    if (t && t.gates.length === 0 && this.store.activeId !== id) this.store.remove(id);
  }

  /** Racing line of the stored best lap (decoded from the ghost), shown faintly on the map. */
  private loadBestLine(): void {
    const t = this.track;
    const rec = t ? getRecord(t) : null;
    const key = t && rec?.ghost ? `${t.id}|${rec.date}|${rec.sig}` : '';
    if (key === this.bestLineFor) return;
    this.bestLineFor = key;
    this.bestLine = null;
    if (!rec?.ghost) return;
    const g = decodeGhost(rec.ghost);
    if (!g) return;
    const n = rec.ghost.n;
    const xz = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      xz[i * 2] = g[i * 7];
      xz[i * 2 + 1] = g[i * 7 + 2];
    }
    this.bestLine = xz;
  }

  private recompute(): void {
    const t = this.track;
    this.openings = [];
    this.levels = [];
    this.route.length = 0;
    this.routeLen = 0;
    if (!t) {
      this.issues = [];
      return;
    }
    refreshAutoDirs(t.gates as TrackGate[]);
    for (const g of t.gates) this.openings.push(gateOpening(g));
    this.issues = validateTrack(t);
    this.levels = t.gates.map((_, i) => {
      let lv: 'ok' | 'warn' | 'error' = 'ok';
      for (const is of this.issues) {
        if (is.gate !== i) continue;
        if (is.level === 'error') return 'error';
        if (is.level === 'warn') lv = 'warn';
      }
      return lv;
    });
    this.computeRoute();
  }

  private computeRoute(): void {
    const t = this.track;
    this.route.length = 0;
    this.routeLen = 0;
    if (!t || t.gates.length < 2) return;
    const px: number[] = [];
    const pz: number[] = [];
    t.gates.forEach((g, i) => {
      const op = this.openings[i] ?? gateOpening(g);
      const u = (op.t0 + op.t1) * 0.5;
      px.push(g.a.x + (g.b.x - g.a.x) * u);
      pz.push(g.a.z + (g.b.z - g.a.z) * u);
    });
    if (t.gates.length === 2) {
      // out-and-back: bow the route so it reads as a loop
      const mx = (px[0] + px[1]) / 2;
      const mz = (pz[0] + pz[1]) / 2;
      const dx = px[1] - px[0];
      const dz = pz[1] - pz[0];
      const l = Math.hypot(dx, dz) || 1;
      const k = Math.min(1.5, l * 0.3);
      px.splice(1, 0, mx - (dz / l) * k);
      pz.splice(1, 0, mz + (dx / l) * k);
      px.push(mx + (dz / l) * k);
      pz.push(mz - (dx / l) * k);
    }
    const n = routeSpline(px, pz, 20, this.route);
    for (let i = 0; i < n; i++) {
      const a = i * 2;
      const b = ((i + 1) % n) * 2;
      this.routeLen += Math.hypot(this.route[b] - this.route[a], this.route[b + 1] - this.route[a + 1]);
    }
  }

  private snapshot(): string {
    return JSON.stringify(this.track?.gates ?? []);
  }

  /** Save the working copy (after an edit) and propagate it to the game if it is the active track. */
  private commit(before: string | null): void {
    const t = this.track;
    if (!t) return;
    if (before !== null) {
      this.undoStack.push(before);
      if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
      this.redoStack = [];
    }
    this.recompute();
    this.store.save(cloneTrack(t));
    if (t.id === this.draftId && t.gates.length > 0) this.draftId = null;
    if (t.id === this.store.activeId) this.pushActive();
    this.renderPanels();
  }

  private pushActive(): void {
    const t = this.track;
    if (!t) return;
    this.onTrackChanged?.(cloneTrack(t));
  }

  private undo(): void {
    const t = this.track;
    const prev = this.undoStack.pop();
    if (!t || prev === undefined) return;
    this.redoStack.push(this.snapshot());
    t.gates = JSON.parse(prev) as TrackGate[];
    this.sel = Math.min(this.sel, t.gates.length - 1);
    this.commit(null);
    this.toast('Undone');
  }

  private redo(): void {
    const t = this.track;
    const next = this.redoStack.pop();
    if (!t || next === undefined) return;
    this.undoStack.push(this.snapshot());
    t.gates = JSON.parse(next) as TrackGate[];
    this.sel = Math.min(this.sel, t.gates.length - 1);
    this.commit(null);
    this.toast('Redone');
  }

  // ---- gate operations -----------------------------------------------------------------------------------

  private finishGate(end: SnapResult): number {
    const t = this.track;
    const a = this.pending;
    if (!t || !a) return -1;
    // clicked the first end's object again (snapping skipped it and fell back to a free point right there)
    if ((a.anchor && a.anchor !== FENCE_ANCHOR && a.anchor === end.anchor) || (this.snapExcluded && !!a.anchor)) {
      this.toast('Pick a different object for the other end', true);
      return -1;
    }
    if (sameFenceSide(a, end)) {
      this.toast('Both ends are on the same fence — pick a point across the gap', true);
      return -1;
    }
    if (t.gates.length >= MAX_GATES) {
      this.pending = null;
      this.toast(`A track can have at most ${MAX_GATES} gates`, true);
      return -1;
    }
    const len = Math.hypot(end.x - a.x, end.z - a.z);
    if (len < 0.3) {
      this.toast('Gate too short', true);
      return -1;
    }
    const before = this.snapshot();
    const ep = (s: SnapResult): GateEndpoint => (s.anchor ? { x: s.x, z: s.z, anchor: s.anchor } : { x: s.x, z: s.z });
    const g: TrackGate = { a: ep(a), b: ep(end), dir: 0, autoDir: true };
    const at = this.sel >= 0 && this.sel < t.gates.length ? this.sel + 1 : t.gates.length;
    t.gates.splice(at, 0, g);
    this.sel = at;
    this.pending = null;
    this.commit(before);
    const op = this.openings[at];
    const gc = op ? gapClass(op.width) : 'ok';
    if (gc === 'blocked') this.toast(`Gate ${gateName(at)} is too narrow for the car`, true);
    else if (gc === 'wide' || gc === 'toowide') this.toast(`Gate ${gateName(at)} is ${fmtM(op.width)} wide — pick two objects closer together`, true);
    else this.toast(at === 0 ? 'Start/finish line set — now add the next gate' : `Gate ${gateName(at)} added`);
    return at;
  }

  private deleteGate(i: number): void {
    const t = this.track;
    if (!t || i < 0 || i >= t.gates.length) return;
    const before = this.snapshot();
    t.gates.splice(i, 1);
    this.sel = t.gates.length ? Math.max(0, Math.min(i - 1, t.gates.length - 1)) : -1;
    if (i === 0 && t.gates.length) this.sel = 0;
    this.commit(before);
  }

  private moveGate(from: number, to: number): void {
    const t = this.track;
    if (!t || from === to || from < 0 || to < 0 || from >= t.gates.length || to >= t.gates.length) return;
    const before = this.snapshot();
    const [g] = t.gates.splice(from, 1);
    t.gates.splice(to, 0, g);
    this.sel = to;
    this.commit(before);
  }

  /** Rotate the order so gate i becomes the start/finish (keeps the lap sequence). */
  private makeStart(i: number): void {
    const t = this.track;
    if (!t || i <= 0 || i >= t.gates.length) return;
    const before = this.snapshot();
    t.gates = [...t.gates.slice(i), ...t.gates.slice(0, i)];
    this.sel = 0;
    this.commit(before);
    this.toast('New start/finish line');
  }

  private flipGate(i: number, either = false): void {
    const t = this.track;
    if (!t || i < 0 || i >= t.gates.length) return;
    const before = this.snapshot();
    const g = t.gates[i] as TrackGate;
    if (either) g.dir = g.dir === 0 ? (inferDir(t.gates, i) || 1) : 0;
    else g.dir = g.dir === 0 ? (inferDir(t.gates, i) || 1) : g.dir === 1 ? -1 : 1;
    g.autoDir = false;
    this.commit(before);
  }

  private autoDirections(): void {
    const t = this.track;
    if (!t) return;
    const before = this.snapshot();
    for (const g of t.gates as TrackGate[]) g.autoDir = true;
    this.commit(before);
    this.toast('Directions follow the gate order again');
  }

  // ---- DOM -------------------------------------------------------------------------------------------

  private ensureDom(): void {
    if (this.root) return;
    if (!cssInjected) {
      const st = document.createElement('style');
      st.textContent = EDITOR_CSS;
      document.head.appendChild(st);
      cssInjected = true;
    }
    const r = document.createElement('div');
    r.className = 'tp-root';
    r.style.display = 'none';
    r.innerHTML = `
      <div class="tp-head">
        <div class="tp-brand">${ICONS.brand}<span>Track planner</span></div>
        <input class="tp-name" spellcheck="false" maxlength="48" aria-label="Track name" />
        <div class="tp-chips"></div>
        <button class="tp-btn primary" data-act="activate" title="Race this track and close the map (Enter)">${ICONS.play}<span>Race this track</span></button>
        <button class="tp-btn ghost" data-act="close" title="Close (M / Esc)">${ICONS.close}<span class="tp-kbd">M</span></button>
      </div>
      <div class="tp-left">
        <div class="tp-sec-h"><span>Tracks</span></div>
        <div class="tp-scroll tp-tracks"></div>
        <div class="tp-sec-h tp-key-h"><span>Map key</span></div>
        <div class="tp-legend">
          <span class="tp-sw" style="background:#5a8a3c"></span><span>Lawn</span>
          <span class="tp-sw" style="background:#a0a466"></span><span>Flattened</span>
          <span class="tp-sw" style="background:#7d5f42"></span><span>Soil</span>
          <span class="tp-sw" style="background:#4e3d2e"></span><span>Packed</span>
          <span class="tp-sw" style="background:#a9a294"></span><span>Gravel</span>
          <span class="tp-sw" style="background:#3c4c55"></span><span>Water</span>
          <span class="tp-sw" style="height:3px;background:#ff8040"></span><span>Best-lap line</span>
          <span class="tp-sw" style="height:0;border-top:2px dotted #fff"></span><span>Gate order</span>
        </div>
        <div class="tp-foot"></div>
      </div>
      <div class="tp-map">
        <canvas></canvas>
        <div class="tp-toolbar">
          <button class="tp-btn" data-tool="select" title="Select & move (V)">${ICONS.select}</button>
          <button class="tp-btn add" data-tool="add" title="Add gate (G)">${ICONS.add}<span>Add gate</span></button>
          <div class="tp-sep"></div>
          <button class="tp-btn icon" data-act="undo" title="Undo (Ctrl+Z)">${ICONS.undo}</button>
          <button class="tp-btn icon" data-act="redo" title="Redo (Ctrl+Shift+Z)">${ICONS.redo}</button>
          <div class="tp-sep"></div>
          <button class="tp-btn icon" data-act="flip" title="Flip direction (F) · Shift+F: either way">${ICONS.flip}</button>
          <button class="tp-btn icon" data-act="delete" title="Delete gate (Del)">${ICONS.trash}</button>
          <div class="tp-sep"></div>
          <button class="tp-btn icon" data-act="zoomout" title="Zoom out (-)">${ICONS.minus}</button>
          <button class="tp-btn icon" data-act="zoomin" title="Zoom in (+)">${ICONS.plus}</button>
          <button class="tp-btn icon" data-act="fit" title="Fit garden (0)">${ICONS.fit}</button>
          <button class="tp-btn icon" data-act="labels" title="Show names (L)">${ICONS.label}</button>
        </div>
        <div class="tp-zoom"></div>
        <div class="tp-hint"></div>
        <div class="tp-tip"></div>
        <div class="tp-toast"></div>
      </div>
      <div class="tp-right">
        <div class="tp-sec-h"><span>Gates <span class="tp-gcount"></span></span>
          <button class="tp-btn sm ghost" data-act="autodir" title="Let directions follow the gate order">Auto directions</button></div>
        <div class="tp-scroll tp-gates"></div>
        <div class="tp-stats"></div>
      </div>
      <div class="tp-modal-bg"><div class="tp-modal"></div></div>`;
    this.container.appendChild(r);
    this.root = r;
    r.addEventListener('keydown', this.onRootKeyDown);
    const q = <T extends Element>(s: string) => r.querySelector(s) as T;
    this.canvas = q<HTMLCanvasElement>('canvas');
    this.ctx = this.canvas.getContext('2d')!;
    this.mapEl = q<HTMLDivElement>('.tp-map');
    this.nameInput = q<HTMLInputElement>('.tp-name');
    this.chipsEl = q<HTMLDivElement>('.tp-chips');
    this.trackListEl = q<HTMLDivElement>('.tp-tracks');
    this.leftFoot = q<HTMLDivElement>('.tp-left .tp-foot');
    this.gateListEl = q<HTMLDivElement>('.tp-gates');
    this.gateCountEl = q<HTMLSpanElement>('.tp-gcount');
    this.statsEl = q<HTMLDivElement>('.tp-stats');
    this.hintEl = q<HTMLDivElement>('.tp-hint');
    this.tipEl = q<HTMLDivElement>('.tp-tip');
    this.toastEl = q<HTMLDivElement>('.tp-toast');
    this.zoomEl = q<HTMLDivElement>('.tp-zoom');
    this.modalBg = q<HTMLDivElement>('.tp-modal-bg');
    this.modalEl = q<HTMLDivElement>('.tp-modal');
    this.activateBtn = q<HTMLButtonElement>('[data-act="activate"]');
    r.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => (this.toolBtns[b.dataset.tool!] = b));

    // header / toolbar / panel buttons (delegated)
    r.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act],[data-tool]');
      if (!b || !r.contains(b)) return;
      if (b.dataset.tool) {
        this.setTool(b.dataset.tool as Tool);
        return;
      }
      this.onAction(b.dataset.act!, b, e as MouseEvent);
    });
    this.nameInput.addEventListener('change', () => this.renameFromInput());
    this.nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        this.renameFromInput();
        this.nameInput.blur();
      }
    });
    this.modalBg.addEventListener('pointerdown', (e) => {
      if (e.target === this.modalBg) this.closeModal();
    });

    // track list: click selects, double-click races. The first click re-renders the list, so the second one lands on
    // a new row element and the browser never fires `dblclick` — use the click count instead.
    this.trackListEl.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-track]');
      if (!row) return;
      if ((e.target as HTMLElement).closest('[data-act]')) return;
      const id = row.dataset.track!;
      if (this.track?.id !== id) this.loadTrack(id);
      if ((e as MouseEvent).detail >= 2) this.activate();
    });

    // gate list: select, actions, drag to reorder
    this.gateListEl.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-gate]');
      if (!row) return;
      const i = Number(row.dataset.gate);
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-gact]')?.dataset.gact;
      if (act === 'dir') this.flipGate(i, (e as MouseEvent).shiftKey);
      else if (act === 'up') this.moveGate(i, i - 1);
      else if (act === 'down') this.moveGate(i, i + 1);
      else if (act === 'del') this.deleteGate(i);
      else if (act === 'sf') this.makeStart(i);
      else {
        this.sel = i;
        this.renderPanels();
      }
    });
    this.gateListEl.addEventListener('dragstart', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-gate]');
      if (!row || !e.dataTransfer) return;
      this.dragRow = Number(row.dataset.gate);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(this.dragRow));
    });
    this.gateListEl.addEventListener('dragover', (e) => {
      if (this.dragRow < 0) return;
      e.preventDefault();
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-gate]');
      this.gateListEl.querySelectorAll('.drop-before,.drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
      if (!row) return;
      const rc = row.getBoundingClientRect();
      const after = e.clientY > rc.top + rc.height / 2;
      row.classList.add(after ? 'drop-after' : 'drop-before');
      const i = Number(row.dataset.gate);
      this.dropIndex = after ? i + 1 : i;
    });
    this.gateListEl.addEventListener('drop', (e) => {
      e.preventDefault();
      const from = this.dragRow;
      let to = this.dropIndex;
      this.dragRow = -1;
      if (from < 0 || to < 0) return;
      if (to > from) to--;
      this.moveGate(from, to);
    });
    this.gateListEl.addEventListener('dragend', () => {
      this.dragRow = -1;
      this.gateListEl.querySelectorAll('.drop-before,.drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
    });

    // map interaction
    const c = this.canvas;
    c.addEventListener('pointerdown', this.onPointerDown);
    c.addEventListener('pointermove', this.onPointerMove);
    c.addEventListener('pointerup', this.onPointerUp);
    c.addEventListener('pointercancel', this.onPointerUp);
    c.addEventListener('pointerleave', () => {
      this.cursor.inside = false;
      this.tipEl.style.display = 'none';
    });
    c.addEventListener('wheel', this.onWheel, { passive: false });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('dblclick', (e) => {
      // double click a gate: flip it
      if (this.tool !== 'select') return;
      const h = this.hitTest(e.offsetX, e.offsetY);
      if (h.kind === 'gate') this.flipGate(h.gate);
    });
    new ResizeObserver(() => {
      if (this.isOpen) this.layout();
    }).observe(this.mapEl);
  }

  private onAction(act: string, el: HTMLElement, e: MouseEvent): void {
    const t = this.track;
    switch (act) {
      case 'close':
        this.close();
        break;
      case 'activate':
        this.activate(true);
        break;
      case 'undo':
        this.undo();
        break;
      case 'redo':
        this.redo();
        break;
      case 'flip':
        if (this.sel >= 0) this.flipGate(this.sel, e.shiftKey);
        break;
      case 'delete':
        if (this.sel >= 0) this.deleteGate(this.sel);
        break;
      case 'zoomin':
        this.zoomBy(1.4, this.view.w / 2, this.view.h / 2);
        break;
      case 'zoomout':
        this.zoomBy(1 / 1.4, this.view.w / 2, this.view.h / 2);
        break;
      case 'fit':
        this.fit();
        break;
      case 'labels':
        this.labels = !this.labels;
        el.classList.toggle('on', this.labels);
        break;
      case 'autodir':
        this.autoDirections();
        break;
      case 'new':
        this.newTrack();
        break;
      case 'dup':
        if (t) {
          const d = this.store.duplicate(t.id);
          if (d) {
            this.loadTrack(d.id);
            this.toast(`Duplicated as “${d.name}”`);
          }
        }
        break;
      case 'del':
        if (t && !this.store.isBuiltin(t.id)) {
          this.confirm(`Delete “${esc(t.name)}”?`, 'Its best lap and ghost are deleted too. This cannot be undone.', 'Delete', () => {
            const wasActive = this.store.activeId === t.id;
            this.store.remove(t.id);
            if (wasActive) {
              const a = this.store.activeId;
              this.onTrackChanged?.(a ? cloneTrack(this.store.get(a)!) : null);
            }
            this.loadTrack(this.store.activeId ?? this.store.list()[0]?.id ?? null);
            this.toast('Track deleted');
          });
        }
        break;
      case 'restore':
        if (t && this.store.isBuiltin(t.id)) {
          this.confirm(`Restore “${esc(t.name)}”?`, 'Puts the built-in gates back (your edits to this track are lost).', 'Restore', () => {
            this.store.restoreBuiltin(t.id);
            this.loadTrack(t.id);
            if (this.store.activeId === t.id) this.pushActive();
            this.toast('Built-in track restored');
          });
        }
        break;
      case 'export':
        if (t) this.openExport(t.id);
        break;
      case 'import':
        this.openImport();
        break;
      case 'clearbest':
        if (t) {
          clearRecord(t.id);
          if (this.store.activeId === t.id) this.pushActive();
          this.renderPanels();
          this.toast('Best lap cleared');
        }
        break;
      case 'modal-close':
        this.closeModal();
        break;
      case 'modal-ok':
        this.modalOk();
        break;
      case 'modal-download':
        if (t) downloadJSON(t.name + '.track', this.store.exportJSON(t.id));
        break;
      case 'modal-copy':
        this.copyExport();
        break;
    }
  }

  private renameFromInput(): void {
    const t = this.track;
    if (!t) return;
    const n = this.nameInput.value.trim();
    if (!n) {
      this.nameInput.value = t.name;
      return;
    }
    if (n === t.name) return;
    this.store.rename(t.id, n);
    t.name = this.store.get(t.id)?.name ?? n;
    // named it: the player means to keep it, even before the first gate
    if (t.id === this.draftId) this.draftId = null;
    if (t.id === this.store.activeId) this.pushActive();
    this.renderPanels();
  }

  private setTool(tool: Tool): void {
    this.tool = tool;
    this.pending = null;
    this.renderToolbar();
    this.renderHint();
  }

  // ---- panels ------------------------------------------------------------------------------------------

  private renderPanels(): void {
    if (!this.root) return;
    this.renderHeader();
    this.renderTrackList();
    this.renderGateList();
    this.renderStats();
    this.renderToolbar();
    this.renderHint();
  }

  private renderHeader(): void {
    const t = this.track;
    if (document.activeElement !== this.nameInput) this.nameInput.value = t?.name ?? '';
    this.nameInput.disabled = !t;
    const chips: string[] = [];
    if (t) {
      const active = this.store.activeId === t.id;
      if (active) chips.push('<span class="tp-chip active"><span class="tp-dot"></span>Active</span>');
      // the raced track was edited down to fewer than 2 gates: the lap timer is off until a gate is added
      if (active && t.gates.length < 2) chips.push('<span class="tp-chip bad">Not raceable — add a gate</span>');
      const errs = this.issues.filter((i) => i.level === 'error').length;
      const warns = this.issues.filter((i) => i.level === 'warn').length;
      if (errs) chips.push(`<span class="tp-chip bad">${errs} problem${errs > 1 ? 's' : ''}</span>`);
      else if (warns) chips.push(`<span class="tp-chip warn">${warns} warning${warns > 1 ? 's' : ''}</span>`);
      else chips.push('<span class="tp-chip good">Ready to race</span>');
      if (this.routeLen > 0) chips.push(`<span class="tp-chip">≈ ${this.routeLen.toFixed(0)} m lap</span>`);
      const gl = this.issues.find((i) => i.gate < 0);
      if (gl) chips.push(`<span class="tp-chip">${esc(gl.msg)}</span>`);
      this.activateBtn.disabled = t.gates.length < 2;
      this.activateBtn.querySelector('span')!.textContent = active ? 'Racing this track' : 'Race this track';
    }
    this.chipsEl.innerHTML = chips.join('');
  }

  private renderTrackList(): void {
    const cur = this.track?.id;
    const active = this.store.activeId;
    this.trackListEl.innerHTML = this.store
      .list()
      .map((t) => {
        const rec = getRecord(t);
        const tags = [
          t.id === active ? '<span class="tp-tag live">LIVE</span>' : '',
          this.store.isBuiltin(t.id) ? '<span class="tp-tag builtin">BUILT-IN</span>' : '',
        ].join('');
        const sub = `${t.gates.length} gate${t.gates.length === 1 ? '' : 's'}${rec ? ` · best ${fmtTime(rec.bestLap)}` : ''}`;
        return `<div class="tp-track${t.id === cur ? ' sel' : ''}" data-track="${esc(t.id)}" title="${esc(t.name)} · click to edit · double-click to race">
          <div class="tp-track-name"><span>${esc(t.name)}</span></div>
          <div class="tp-track-sub"><span>${sub}</span>${tags}</div></div>`;
      })
      .join('');
    const t = this.track;
    const builtin = !!t && this.store.isBuiltin(t.id);
    this.leftFoot.innerHTML = `
      <button class="tp-btn sm" data-act="new" title="New empty track">New</button>
      <button class="tp-btn sm" data-act="dup" ${t ? '' : 'disabled'} title="Copy this track">Duplicate</button>
      ${builtin
        ? `<button class="tp-btn sm" data-act="restore" ${t && this.store.isModifiedBuiltin(t.id) ? '' : 'disabled'} title="Put the built-in gates back">Restore</button>`
        : `<button class="tp-btn sm danger" data-act="del" ${t ? '' : 'disabled'} title="Delete this track">Delete</button>`}
      <button class="tp-btn sm" data-act="import" title="Paste a track as JSON">Import</button>
      <button class="tp-btn sm" data-act="export" ${t ? '' : 'disabled'} title="Download or copy this track as JSON">Export</button>`;
  }

  private renderGateList(): void {
    const t = this.track;
    this.gateCountEl.textContent = t ? `(${t.gates.length})` : '';
    if (!t) {
      this.gateListEl.innerHTML = '<div class="tp-empty">No track selected.</div>';
      return;
    }
    if (!t.gates.length) {
      this.gateListEl.innerHTML = `<div class="tp-empty">No gates yet.<br/>Press <b>G</b> (or <b>Add gate</b>) and click two objects —<br/>a tree and a lamp, a rock and the fence —<br/>to draw the <b>start/finish</b> line.</div>`;
      return;
    }
    const rows: string[] = [];
    t.gates.forEach((g, i) => {
      const op = this.openings[i];
      const lv = this.levels[i];
      const sf = i === 0;
      // screen angle of the crossing direction
      const ex = g.b.x - g.a.x;
      const ez = g.b.z - g.a.z;
      const ang = (Math.atan2(ex * (g.dir || 1), -ez * (g.dir || 1)) * 180) / Math.PI;
      const dirIcon = g.dir === 0 ? ICONS.both : ICONS.arrow;
      const dirTitle = g.dir === 0 ? 'Either direction (click to set one)' : `Drive through this way${(g as TrackGate).autoDir ? ' (auto)' : ''} · click to flip · Shift+click: either way`;
      const issues = this.issues.filter((is) => is.gate === i);
      rows.push(`<div class="tp-gate${i === this.sel ? ' sel' : ''}" data-gate="${i}" draggable="true">
        <div class="tp-gnum${sf ? ' sf' : ''}${lv === 'error' ? ' bad' : lv === 'warn' ? ' warn' : ''}" title="${sf ? 'Start / finish' : `Gate ${i}`} · drag to reorder">${sf ? 'S' : i}</div>
        <div class="tp-glabel"><div>${esc(gateLabel(g))}</div>
          <div class="tp-gsub">gap <span class="${gapCss(lv, op.width)}">${fmtM(Math.max(0, op.width))}</span>
          · <span class="tp-gdir" style="transform:rotate(${ang.toFixed(0)}deg)">${dirIcon}</span>${g.dir === 0 ? ' either way' : ''}${sf ? ' · start / finish' : ''}</div></div>
        <div class="tp-gact">
          <button class="tp-btn tp-dir" data-gact="dir" title="${dirTitle}"><span style="display:inline-flex;transform:rotate(${ang.toFixed(0)}deg)">${dirIcon}</span></button>
          ${sf ? '' : `<button class="tp-btn" data-gact="sf" title="Make this the start/finish">${ICONS.flag}</button>`}
          <button class="tp-btn" data-gact="up" title="Move earlier" ${i === 0 ? 'disabled' : ''}>${ICONS.up}</button>
          <button class="tp-btn" data-gact="down" title="Move later" ${i === t.gates.length - 1 ? 'disabled' : ''}>${ICONS.down}</button>
          <button class="tp-btn" data-gact="del" title="Delete gate">${ICONS.x}</button>
        </div></div>`);
      if (issues.length) rows.push(`<div class="tp-issues">${issues.map((is) => `<div class="tp-issue ${is.level}">${esc(is.msg)}</div>`).join('')}</div>`);
    });
    this.gateListEl.innerHTML = rows.join('');
    const selEl = this.gateListEl.querySelector('.tp-gate.sel');
    if (selEl) (selEl as HTMLElement).scrollIntoView({ block: 'nearest' });
  }

  private renderStats(): void {
    const t = this.track;
    if (!t) {
      this.statsEl.innerHTML = '';
      return;
    }
    const rec = getRecord(t);
    const ghost = rec?.ghost ? ' <small>+ ghost</small>' : '';
    this.statsEl.innerHTML = `
      <div><div class="tp-stat-l">Best lap</div><div class="tp-stat-v">${fmtTime(rec?.bestLap)}${rec ? ' <small>s</small>' : ''}${ghost}</div></div>
      <div><div class="tp-stat-l">Lap length</div><div class="tp-stat-v">${this.routeLen > 0 ? `≈ ${this.routeLen.toFixed(0)} <small>m</small>` : '—'}</div></div>
      <div style="grid-column:1/3;padding:4px 0 8px;display:flex;gap:6px">
        <button class="tp-btn sm" data-act="clearbest" ${rec ? '' : 'disabled'} title="Forget the best lap and ghost">Clear best lap</button>
      </div>`;
  }

  private renderToolbar(): void {
    for (const k of Object.keys(this.toolBtns)) this.toolBtns[k].classList.toggle('on', k === this.tool);
    const r = this.root!;
    const has = this.sel >= 0 && !!this.track && this.sel < this.track.gates.length;
    (r.querySelector('[data-act="flip"]') as HTMLButtonElement).disabled = !has;
    (r.querySelector('[data-act="delete"]') as HTMLButtonElement).disabled = !has;
    (r.querySelector('[data-act="undo"]') as HTMLButtonElement).disabled = !this.undoStack.length;
    (r.querySelector('[data-act="redo"]') as HTMLButtonElement).disabled = !this.redoStack.length;
  }

  private renderHint(): void {
    const t = this.track;
    let h: string;
    if (!t) h = 'Pick a track on the left, or press <b>New</b>.';
    else if (this.tool === 'add') {
      const where = this.sel >= 0 && this.sel < t.gates.length ? ` · inserts after gate <b>${gateName(this.sel)}</b>` : '';
      if (this.pending) h = `Now click the <b>other end</b> of the gate · Esc cancels${where}`;
      else if (!t.gates.length) h = 'Draw the <b>start/finish</b>: click a tree, lamp, bush, rock, the shed or the fence, then a second one';
      else h = `Click the <b>first end</b> — snaps to obstacles &amp; the fence (hold <b>Alt</b> for a free point)${where}`;
    } else if (this.sel >= 0 && this.sel < t.gates.length) {
      h = `Gate <b>${gateName(this.sel)}</b>: drag its ends to re-anchor · <b>F</b> flip · <b>Del</b> delete · <b>G</b> adds a gate after it`;
    } else if (t.gates.length < 2) h = 'Press <b>G</b> to draw gates between obstacles — a lap needs at least two';
    else h = 'Click a gate to select it · double-click flips it · <b>G</b> draws a new gate · drag to pan, wheel to zoom';
    this.hintEl.innerHTML = h;
  }

  // ---- modal dialogs -------------------------------------------------------------------------------------

  private openModal(kind: 'import' | 'export' | 'confirm', html: string): void {
    this.modalKind = kind;
    this.modalEl.innerHTML = html;
    this.modalBg.classList.add('show');
  }

  private closeModal(): void {
    if (this.modalKind === 'none') return;
    this.modalKind = 'none';
    this.confirmAction = null;
    this.modalBg.classList.remove('show');
    this.modalEl.innerHTML = '';
  }

  private confirm(title: string, text: string, ok: string, fn: () => void): void {
    this.confirmAction = fn;
    this.openModal('confirm', `<h3>${title}</h3><p>${text}</p>
      <div class="tp-row"><button class="tp-btn" data-act="modal-close">Cancel</button>
      <button class="tp-btn primary" data-act="modal-ok">${ok}</button></div>`);
  }

  private openExport(id: string): void {
    const json = this.store.exportJSON(id);
    this.openModal('export', `<h3>Export track</h3><p>Paste this JSON into <b>Import</b> to load the track.</p>
      <textarea readonly spellcheck="false">${esc(json)}</textarea>
      <div class="tp-row"><span class="tp-err"></span><button class="tp-btn" data-act="modal-close">Close</button>
      <button class="tp-btn" data-act="modal-copy">Copy to clipboard</button>
      <button class="tp-btn primary" data-act="modal-download">Download JSON</button></div>`);
    const ta = this.modalEl.querySelector('textarea')!;
    ta.focus();
    ta.select();
  }

  private openImport(): void {
    this.openModal('import', `<h3>Import track</h3><p>Paste a track exported from the planner (one track or a list).</p>
      <textarea spellcheck="false" placeholder='{"name": "My track", "gates": [ … ]}'></textarea>
      <div class="tp-row"><span class="tp-err"></span><button class="tp-btn" data-act="modal-close">Cancel</button>
      <button class="tp-btn primary" data-act="modal-ok">Import</button></div>`);
    this.modalEl.querySelector('textarea')!.focus();
  }

  private copyExport(): void {
    const ta = this.modalEl.querySelector('textarea');
    if (!ta) return;
    const done = () => this.toast('Copied to clipboard');
    const fallback = () => {
      ta.select();
      try {
        document.execCommand('copy');
        done();
      } catch {
        (this.modalEl.querySelector('.tp-err') as HTMLElement).textContent = 'Select the text and copy it manually.';
      }
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(ta.value).then(done, fallback);
    else fallback();
  }

  private modalOk(): void {
    if (this.modalKind === 'confirm') {
      const fn = this.confirmAction;
      this.closeModal();
      fn?.();
    } else if (this.modalKind === 'import') {
      const ta = this.modalEl.querySelector('textarea')!;
      const res = this.store.importJSON(ta.value);
      if (res.error) {
        (this.modalEl.querySelector('.tp-err') as HTMLElement).textContent = res.error;
        return;
      }
      this.closeModal();
      this.loadTrack(res.tracks[0].id);
      this.toast(res.tracks.length > 1 ? `Imported ${res.tracks.length} tracks` : `Imported “${res.tracks[0].name}”`);
    }
  }

  private toast(msg: string, bad = false): void {
    if (!this.toastEl) return;
    this.toastEl.textContent = msg;
    this.toastEl.classList.toggle('bad', bad);
    this.toastEl.classList.add('show');
    this.toastTimer = 2.2;
  }

  // ---- view --------------------------------------------------------------------------------------------

  private layout(): void {
    const rc = this.mapEl.getBoundingClientRect();
    const w = Math.max(50, Math.round(rc.width));
    const h = Math.max(50, Math.round(rc.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const relZoom = this.view.scale / this.fitScale;
    const first = this.canvas.width === 300 && this.canvas.height === 150;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.view.w = w;
    this.view.h = h;
    this.fitScale = Math.min((w - 40) / (WORLD.width + 0.8), (h - 110) / (WORLD.depth + 0.8));
    if (first || !Number.isFinite(relZoom)) this.fit();
    else this.view.scale = this.fitScale * relZoom;
    this.staticKey[0] = NaN;
  }

  private fit(): void {
    this.view.scale = this.fitScale;
    this.view.cx = (WORLD.minX + WORLD.maxX) / 2;
    // leave room for the toolbar on top and the hint at the bottom
    this.view.cz = (WORLD.minZ + WORLD.maxZ) / 2 - 4 / this.fitScale;
  }

  private zoomBy(f: number, sx: number, sy: number): void {
    const v = this.view;
    const wx = toWX(v, sx);
    const wz = toWZ(v, sy);
    v.scale = Math.min(this.fitScale * 12, Math.max(this.fitScale * 0.75, v.scale * f));
    v.cx = wx - (sx - v.w / 2) / v.scale;
    v.cz = wz - (sy - v.h / 2) / v.scale;
    this.clampView();
  }

  private clampView(): void {
    const v = this.view;
    v.cx = Math.min(WORLD.maxX, Math.max(WORLD.minX, v.cx));
    v.cz = Math.min(WORLD.maxZ, Math.max(WORLD.minZ, v.cz));
  }

  // ---- pointer -------------------------------------------------------------------------------------------

  private snapAt(x: number, z: number, free: boolean, exclude: string | null, out: SnapResult): SnapResult {
    if (free) {
      this.snapExcluded = false;
      delete out.anchor;
      delete out.obstacle;
      clampToGarden(x, z, out);
      return out;
    }
    snapPoint(x, z, Math.max(0.22, 16 / this.view.scale), out);
    this.snapExcluded = !!exclude && out.anchor === exclude && exclude !== FENCE_ANCHOR;
    if (this.snapExcluded) {
      delete out.anchor;
      delete out.obstacle;
      clampToGarden(x, z, out);
    }
    return out;
  }

  private hitTest(sx: number, sy: number): Hover {
    const t = this.track;
    const v = this.view;
    if (t) {
      // endpoints (selected gate first)
      const order: number[] = [];
      if (this.sel >= 0 && this.sel < t.gates.length) order.push(this.sel);
      for (let i = 0; i < t.gates.length; i++) if (i !== this.sel) order.push(i);
      for (const i of order) {
        const g = t.gates[i];
        for (const end of ['a', 'b'] as const) {
          const p = g[end];
          if (Math.hypot(toSX(v, p.x) - sx, toSY(v, p.z) - sy) < (i === this.sel ? 11 : 8)) return { kind: 'end', gate: i, end };
        }
      }
      let best = -1;
      let bestD = 8;
      t.gates.forEach((g, i) => {
        const ax = toSX(v, g.a.x);
        const ay = toSY(v, g.a.z);
        const bx = toSX(v, g.b.x);
        const by = toSY(v, g.b.z);
        const dx = bx - ax;
        const dy = by - ay;
        const l2 = dx * dx + dy * dy || 1;
        const u = Math.max(0, Math.min(1, ((sx - ax) * dx + (sy - ay) * dy) / l2));
        const d = Math.hypot(ax + dx * u - sx, ay + dy * u - sy);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      });
      if (best >= 0) return { kind: 'gate', gate: best };
    }
    const wx = toWX(v, sx);
    const wz = toWZ(v, sy);
    let bo: Obstacle | null = null;
    let bd = 1e9;
    for (const o of MAP_OBSTACLES) {
      const d = obstacleSurfaceDist(o, wx, wz) - Math.max(0.08, 7 / v.scale);
      if (d < 0 && d < bd) {
        bd = d;
        bo = o;
      }
    }
    // tree canopies count for hover names too (but trunks/bodies win)
    if (!bo) {
      for (const o of MAP_OBSTACLES) {
        if (o.kind === 'tree' && Math.hypot(wx - o.x, wz - o.z) < (o.canopyRadius ?? 1) * 0.92) {
          bo = o;
          break;
        }
      }
    }
    if (bo) return { kind: 'obstacle', o: bo };
    const f = projectToFence(wx, wz);
    const outside = wx < WORLD.minX || wx > WORLD.maxX || wz < WORLD.minZ || wz > WORLD.maxZ;
    if (outside || f.dist < Math.max(0.12, 6 / v.scale)) {
      const gardenGate = Math.abs(f.z - WORLD.maxZ) < 0.1 && f.x > GARDEN_GATE.x0 && f.x < GARDEN_GATE.x1;
      return { kind: 'fence', gardenGate };
    }
    return { kind: 'none' };
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (!this.track) return;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic or already released pointer */
    }
    const sx = e.offsetX;
    const sy = e.offsetY;
    this.updateCursor(sx, sy);
    const v = this.view;
    const panBtn = e.button === 1 || e.button === 2 || this.spaceDown;
    if (panBtn) {
      if (e.button === 2 && this.pending) {
        this.pending = null;
        this.renderHint();
        return;
      }
      this.drag = { kind: 'pan', sx, sy, cx: v.cx, cz: v.cz, moved: false, clickGate: -2 };
      return;
    }
    if (e.button !== 0) return;
    if (this.tool === 'add') {
      const s = this.snapAt(this.cursor.x, this.cursor.z, e.altKey, this.pending?.anchor ?? null, this.snap);
      if (!this.pending) {
        this.pending = { x: s.x, z: s.z, anchor: s.anchor, obstacle: s.obstacle };
        this.drag = { kind: 'create', sx, sy, moved: false };
        this.renderHint();
      } else {
        this.finishGate(s);
        this.renderHint();
      }
      return;
    }
    const h = this.hitTest(sx, sy);
    if (h.kind === 'end') {
      this.sel = h.gate;
      this.drag = { kind: 'end', gate: h.gate, end: h.end, before: this.snapshot(), moved: false, sx, sy };
      this.renderPanels();
      return;
    }
    this.drag = { kind: 'pan', sx, sy, cx: v.cx, cz: v.cz, moved: false, clickGate: h.kind === 'gate' ? h.gate : -1 };
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    const sx = e.offsetX;
    const sy = e.offsetY;
    this.altDown = e.altKey;
    this.updateCursor(sx, sy);
    const d = this.drag;
    const v = this.view;
    if (d?.kind === 'pan') {
      if (Math.hypot(sx - d.sx, sy - d.sy) > 4) d.moved = true;
      if (d.moved) {
        v.cx = d.cx - (sx - d.sx) / v.scale;
        v.cz = d.cz - (sy - d.sy) / v.scale;
        this.clampView();
      }
    } else if (d?.kind === 'end' && this.track) {
      if (!d.moved && Math.hypot(sx - d.sx, sy - d.sy) < 3) return;
      d.moved = true;
      const g = this.track.gates[d.gate];
      const other = d.end === 'a' ? g.b : g.a;
      const s = this.snapAt(this.cursor.x, this.cursor.z, e.altKey, other.anchor ?? null, this.snap);
      const ep = g[d.end];
      ep.x = s.x;
      ep.z = s.z;
      if (s.anchor) ep.anchor = s.anchor;
      else delete ep.anchor;
      this.openings[d.gate] = gateOpening(g);
      refreshAutoDirs(this.track.gates as TrackGate[]);
      this.computeRoute();
    } else if (d?.kind === 'create') {
      if (Math.hypot(sx - d.sx, sy - d.sy) > 8) d.moved = true;
    }
    if (!d || d.kind !== 'pan') this.hover = this.drag?.kind === 'end' ? this.hover : this.hitTest(sx, sy);
    else this.hover = { kind: 'none' };
    this.updateTip();
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    const d = this.drag;
    this.drag = null;
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    if (!d) return;
    if (d.kind === 'pan') {
      if (!d.moved && d.clickGate !== -2) {
        this.sel = d.clickGate;
        this.renderPanels();
      }
    } else if (d.kind === 'end') {
      if (d.moved && this.track) {
        const g = this.track.gates[d.gate];
        if (g && sameFenceSide(g.a, g.b)) {
          // dropped onto the fence side the other end is tied to: put the gate back
          this.track.gates = JSON.parse(d.before) as TrackGate[];
          this.recompute();
          this.renderPanels();
          this.toast('Both ends are on the same fence — pick a point across the gap', true);
          return;
        }
        this.commit(d.before);
        const op = this.openings[d.gate];
        const gc = op ? gapClass(op.width) : 'ok';
        if (gc === 'blocked') this.toast('Too narrow for the car here', true);
        else if (gc === 'wide' || gc === 'toowide') this.toast(`${fmtM(op.width)} wide — pick two objects closer together`, true);
      }
    } else if (d.kind === 'create') {
      if (d.moved) {
        this.updateCursor(e.offsetX, e.offsetY);
        const s = this.snapAt(this.cursor.x, this.cursor.z, e.altKey, this.pending?.anchor ?? null, this.snap);
        this.finishGate(s);
      }
      this.renderHint();
    }
  };

  private readonly onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const k = e.ctrlKey ? 0.012 : 0.0022;
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    this.zoomBy(Math.exp(-dy * k), e.offsetX, e.offsetY);
    this.updateCursor(e.offsetX, e.offsetY);
  };

  private updateCursor(sx: number, sy: number): void {
    this.cursor.sx = sx;
    this.cursor.sy = sy;
    this.cursor.x = toWX(this.view, sx);
    this.cursor.z = toWZ(this.view, sy);
    this.cursor.inside = true;
  }

  private updateTip(): void {
    const tip = this.tipEl;
    let html = '';
    const t = this.track;
    if (this.tool === 'add' || this.drag?.kind === 'end') {
      const s = this.snapAt(this.cursor.x, this.cursor.z, this.altDown, this.pending?.anchor ?? null, this.snap);
      const what = s.obstacle ? `${esc(s.obstacle.name)}<small>${KIND_LABEL[s.obstacle.kind] ?? ''}</small>` : s.anchor === FENCE_ANCHOR ? 'Fence' : 'Free point';
      html = what;
      const from = this.pending ?? (this.drag?.kind === 'end' && t ? t.gates[this.drag.gate][this.drag.end === 'a' ? 'b' : 'a'] : null);
      if (from) {
        const op = gateOpening({ a: from, b: s, dir: 0 });
        const gc = gapClass(op.width);
        const note = gc === 'toowide' ? ' · far too wide' : gc === 'wide' ? ' · wide' : '';
        html += `<small style="color:${GAP_TIP_COLOR[gc]}">gap ${fmtM(Math.max(0, op.width))}${note}</small>`;
      }
    } else if (this.hover.kind === 'obstacle') {
      html = `${esc(this.hover.o.name)}<small>${KIND_LABEL[this.hover.o.kind] ?? ''}</small>`;
    } else if (this.hover.kind === 'fence') {
      html = this.hover.gardenGate ? 'Garden gate<small>closed · part of the fence</small>' : 'Fence<small>gate ends can be tied to it</small>';
    } else if (this.hover.kind === 'gate' && t) {
      const g = t.gates[this.hover.gate];
      html = `${this.hover.gate === 0 ? 'Start / finish' : `Gate ${this.hover.gate}`}<small>${esc(gateLabel(g))} · gap ${fmtM(Math.max(0, this.openings[this.hover.gate]?.width ?? 0))}</small>`;
    } else if (this.hover.kind === 'end' && t) {
      const ep = t.gates[this.hover.gate][this.hover.end];
      html = `${ep.anchor ? esc(OBSTACLE_BY_ID.get(ep.anchor)?.name ?? 'Fence') : 'Free point'}<small>drag to move</small>`;
    }
    if (html && this.cursor.inside) {
      tip.innerHTML = html;
      tip.style.display = 'block';
      tip.style.left = `${this.cursor.sx}px`;
      tip.style.top = `${this.cursor.sy}px`;
      // keep it inside the map: open to the left of the cursor near the right edge
      tip.classList.toggle('flip', this.cursor.sx > this.view.w - 200);
    } else tip.style.display = 'none';
  }

  // ---- keyboard ------------------------------------------------------------------------------------------

  /**
   * Window capture-phase keydown: runs before the game's Input. While the planner is open no key reaches the game
   * (Input would re-toggle the map on M). Keys typed into the planner's own text fields are let through to the
   * field and stopped at the planner root instead (see onRootKeyDown), so the field's own handlers still run.
   */
  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (!this.isOpen || e === this.openEvent) return;
    if (e.key === 'Alt') this.altDown = true;
    const tgt = e.target as HTMLElement | null;
    const typing = !!tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA') && !!this.root?.contains(tgt);
    if (typing) return;
    e.stopImmediatePropagation();
    if (this.modalKind !== 'none') {
      if (e.key === 'Escape') this.closeModal();
      else if (e.key === 'Enter' && this.modalKind === 'confirm') this.modalOk();
      return;
    }
    if (e.code === 'Space') {
      this.spaceDown = true;
      e.preventDefault();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const t = this.track;
    let handled = true;
    switch (e.code) {
      case 'Escape':
        if (this.pending) {
          this.pending = null;
          this.renderHint();
        } else if (this.tool === 'add') this.setTool('select');
        else this.close();
        break;
      case 'KeyM':
        if (!mod) this.close();
        break;
      case 'KeyZ':
        if (mod) {
          if (e.shiftKey) this.redo();
          else this.undo();
        } else handled = false;
        break;
      case 'KeyY':
        if (mod) this.redo();
        else handled = false;
        break;
      case 'KeyV':
      case 'KeyS':
        if (!mod) this.setTool('select');
        else handled = false;
        break;
      case 'KeyG':
      case 'KeyA':
        if (!mod) this.setTool('add');
        else handled = false;
        break;
      case 'KeyF':
        if (this.sel >= 0) this.flipGate(this.sel, e.shiftKey);
        break;
      case 'KeyL':
        this.labels = !this.labels;
        this.root?.querySelector('[data-act="labels"]')?.classList.toggle('on', this.labels);
        break;
      case 'Delete':
      case 'Backspace':
        if (this.sel >= 0) this.deleteGate(this.sel);
        break;
      case 'BracketLeft':
        if (t && t.gates.length) {
          this.sel = this.sel <= 0 ? t.gates.length - 1 : this.sel - 1;
          this.renderPanels();
        }
        break;
      case 'BracketRight':
        if (t && t.gates.length) {
          this.sel = (this.sel + 1) % t.gates.length;
          this.renderPanels();
        }
        break;
      case 'Digit0':
      case 'Numpad0':
        this.fit();
        break;
      case 'Equal':
      case 'NumpadAdd':
        this.zoomBy(1.4, this.view.w / 2, this.view.h / 2);
        break;
      case 'Minus':
      case 'NumpadSubtract':
        this.zoomBy(1 / 1.4, this.view.w / 2, this.view.h / 2);
        break;
      case 'Enter':
        this.activate(true);
        break;
      default:
        handled = false;
    }
    if (handled) e.preventDefault();
  };

  /** Key-ups always reach the game (a driving key released while the planner is open must not stay held). */
  private readonly onKeyUp = (e: KeyboardEvent): void => {
    if (e.key === 'Alt') this.altDown = false;
    if (e.code === 'Space') this.spaceDown = false;
  };

  /** Keydowns typed into the planner's fields stop here (bubble phase) so they never reach the game. */
  private readonly onRootKeyDown = (e: KeyboardEvent): void => {
    e.stopPropagation();
    const tgt = e.target as HTMLElement | null;
    if (e.key !== 'Escape' || !tgt) return;
    if (this.modalKind !== 'none') this.closeModal();
    else tgt.blur();
  };

  // ---- drawing -----------------------------------------------------------------------------------------

  private draw(): void {
    if (!this.root || !this.map) return;
    const ctx = this.ctx;
    const v = this.view;
    const dpr = this.dpr;
    // cached static layer: ground image + fence + obstacles
    const k = this.staticKey;
    if (k[0] !== v.scale || k[1] !== v.cx || k[2] !== v.cz || k[3] !== v.w || k[4] !== v.h || k[5] !== dpr || k[6] !== this.mapImageVersion || !this.staticLayer) {
      k[0] = v.scale;
      k[1] = v.cx;
      k[2] = v.cz;
      k[3] = v.w;
      k[4] = v.h;
      k[5] = dpr;
      k[6] = this.mapImageVersion;
      if (!this.staticLayer) this.staticLayer = document.createElement('canvas');
      const sl = this.staticLayer;
      if (sl.width !== this.canvas.width || sl.height !== this.canvas.height) {
        sl.width = this.canvas.width;
        sl.height = this.canvas.height;
      }
      const sc = sl.getContext('2d')!;
      sc.setTransform(1, 0, 0, 1, 0, 0);
      sc.clearRect(0, 0, sl.width, sl.height);
      sc.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawBoard(sc, v, this.map.canvas);
      drawObstacles(sc, v);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.staticLayer, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const t = this.track;
    // anchors of the selected gate
    if (t && this.sel >= 0 && this.sel < t.gates.length) {
      const g = t.gates[this.sel];
      for (const ep of [g.a, g.b]) {
        const o = ep.anchor ? OBSTACLE_BY_ID.get(ep.anchor) : undefined;
        if (o) drawObstacleRing(ctx, v, o, 'rgba(255,255,255,0.9)', 2);
      }
    }
    if (this.hover.kind === 'obstacle' && this.tool === 'select') drawObstacleRing(ctx, v, this.hover.o, 'rgba(255,255,255,0.7)', 1.5);

    if (t) {
      if (this.bestLine && t.gates.length > 1) this.drawBestLine(ctx);
      drawRoute(ctx, v, this.route, this.time);
      const isActive = this.store.activeId === t.id;
      for (let i = t.gates.length - 1; i >= 0; i--) {
        const op = this.openings[i];
        if (!op) continue;
        drawGate(ctx, v, t.gates[i], op, {
          index: i,
          selected: i === this.sel,
          hovered: this.hover.kind === 'gate' && this.hover.gate === i,
          level: this.levels[i] ?? 'ok',
          next: isActive && i === this.liveNext && t.gates.length > 1,
          time: this.time,
        });
      }
    }

    // snapping preview / pending gate
    const showSnap = this.cursor.inside && (this.tool === 'add' || this.drag?.kind === 'end');
    if (showSnap) {
      const s = this.snapAt(this.cursor.x, this.cursor.z, this.altDown, this.pending?.anchor ?? null, this.snap);
      if (this.pending && t) {
        const op = gateOpening({ a: this.pending, b: s, dir: 0 });
        const gc = gapClass(op.width);
        ctx.save();
        ctx.lineCap = 'round';
        ctx.setLineDash([7, 6]);
        ctx.lineDashOffset = -this.time * 20;
        ctx.strokeStyle = 'rgba(10,12,10,0.8)';
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.moveTo(toSX(v, this.pending.x), toSY(v, this.pending.z));
        ctx.lineTo(toSX(v, s.x), toSY(v, s.z));
        ctx.stroke();
        ctx.strokeStyle = gc === 'blocked' || gc === 'toowide' ? COLORS.error : gc === 'wide' ? COLORS.warn : COLORS.gate;
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.restore();
        if (this.pending.obstacle) drawObstacleRing(ctx, v, this.pending.obstacle, COLORS.gate, 2.5);
        this.dot(ctx, this.pending.x, this.pending.z, COLORS.gate);
      }
      if (s.obstacle) drawObstacleRing(ctx, v, s.obstacle, '#ffffff', 2.5, 0.14);
      else if (s.anchor === FENCE_ANCHOR) {
        ctx.save();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 4;
        ctx.lineCap = 'round';
        const along = Math.abs(s.x) > Math.abs(WORLD.maxX) - 0.1 ? 'z' : 'x';
        ctx.beginPath();
        if (along === 'z') {
          ctx.moveTo(toSX(v, s.x), toSY(v, s.z - 0.6));
          ctx.lineTo(toSX(v, s.x), toSY(v, s.z + 0.6));
        } else {
          ctx.moveTo(toSX(v, s.x - 0.6), toSY(v, s.z));
          ctx.lineTo(toSX(v, s.x + 0.6), toSY(v, s.z));
        }
        ctx.stroke();
        ctx.restore();
      }
      this.dot(ctx, s.x, s.z, '#ffffff');
    }

    const prog = this.map.progress;
    if (prog >= 0 && !this.map.isBuilt) {
      const y = toSY(v, WORLD.minZ + prog * WORLD.depth);
      const x0 = toSX(v, WORLD.minX);
      const x1 = toSX(v, WORLD.maxX);
      const gr = ctx.createLinearGradient(0, y - 26, 0, y);
      gr.addColorStop(0, 'rgba(255,214,80,0)');
      gr.addColorStop(1, 'rgba(255,214,80,0.35)');
      ctx.fillStyle = gr;
      ctx.fillRect(x0, y - 26, x1 - x0, 26);
      ctx.fillStyle = 'rgba(255,230,140,0.9)';
      ctx.fillRect(x0, y - 1, x1 - x0, 2);
    }
    if (this.labels) this.drawLabels(ctx);
    if (this.car.valid) drawCar(ctx, v, this.car.x, this.car.z, this.car.yaw, this.time);
    this.zoomEl.textContent = `${(v.scale / this.fitScale).toFixed(1)}×`;
  }

  private drawBestLine(ctx: CanvasRenderingContext2D): void {
    const l = this.bestLine!;
    const v = this.view;
    const n = l.length / 2;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = toSX(v, l[i * 2]);
      const y = toSY(v, l[i * 2 + 1]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = 'rgba(20,10,0,0.35)';
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,128,64,0.85)';
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.restore();
  }

  private dot(ctx: CanvasRenderingContext2D, x: number, z: number, color: string): void {
    const v = this.view;
    ctx.beginPath();
    ctx.arc(toSX(v, x), toSY(v, z), 5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(10,12,10,0.9)';
    ctx.stroke();
  }

  private drawLabels(ctx: CanvasRenderingContext2D): void {
    const v = this.view;
    ctx.save();
    ctx.font = '600 11px ui-sans-serif, -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    for (const o of MAP_OBSTACLES) {
      const x = toSX(v, o.x);
      const y = toSY(v, o.z) + Math.max(8, (o.kind === 'tree' ? o.radius : o.kind === 'shed' ? (o.halfZ ?? 1) : o.radius) * v.scale + 4);
      ctx.strokeStyle = 'rgba(10,12,10,0.85)';
      ctx.lineWidth = 3.5;
      ctx.strokeText(o.name, x, y);
      ctx.fillStyle = '#f2f5f0';
      ctx.fillText(o.name, x, y);
    }
    ctx.restore();
  }
}
