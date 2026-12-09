// Garden designer: a full-screen overlay to create obstacle-free custom gardens — pick a size, paint lawn / dirt /
// gravel, place puddles, choose lamps and bumpiness — stored through GardenStore (src/world/gardenDef.ts).
//
// Independence: this module (and everything under src/designer/) imports only gardenDef.ts plus DOM / canvas code —
// never three.js or src/world/layout.ts — because the game's layout is built from the garden chosen at page load.
//
// Keys while open (window capture phase, so the game underneath never sees them): 1 / 2 / 3 lawn / dirt / gravel ·
// B brush · L line · P puddles · F fill the garden · [ ] brush size · G grid · 0 fit · + / - zoom ·
// Ctrl/Cmd+Z undo · Shift+Ctrl/Cmd+Z or Ctrl+Y redo · Del delete puddle · arrows nudge puddle · N new garden ·
// Esc cancel / deselect / close. Mouse: drag to paint (Shift-click = straight line from the last stroke),
// Space-drag / right-drag / middle-drag pan, wheel zoom.
// Edits autosave (debounced) to GardenStore; "Play" saves, sets GardenStore.activeId and calls onPlay(id).
import {
  clampSize, decodePaint, DEFAULT_GARDEN_ID, encodePaint, GARDEN_LIMITS, GardenStore, PAINT, resizePaint,
  type GardenDef, type PaintKind, type PuddleDef,
} from '../world/gardenDef';
import { BACK_GARDEN_INFO, backGardenSvg } from './builtinPreview';
import {
  badge, drawBoardShadow, drawBrushCursor, drawFence, drawGrid, drawLamps, drawLegend, drawPuddle, drawPuddleDraft,
  drawPuddleSelection, drawStripPreview, puddleHandles, toSX, toSY, toWX, toWZ, type PuddleHandle,
} from './designerDraw';
import { DESIGNER_CSS, ICONS } from './designerStyles';
import {
  BRUSH_MAX, BRUSH_MIN, clampPuddle, fenceLampSpots, insidePuddle, makeGrid, MAX_PUDDLES, puddleArea, PUDDLE_MAX_R,
  PUDDLE_MIN_R, type Grid,
} from './paintOps';
import { PaintLayer, type BoardView } from './PaintLayer';
import { renderThumb, SURFACE_CSS, SURFACE_NAMES } from './surfaces';
import { TEMPLATE_BY_ID, TEMPLATES } from './templates';

type Tool = 'brush' | 'line' | 'puddle';

/** Everything undo / redo restores. */
interface Snap {
  width: number;
  depth: number;
  paint: string;
  puddles: PuddleDef[];
  lamps: 'none' | 'fence';
  bumpiness: number;
}

type Drag =
  | { kind: 'pan'; id: number; sx: number; sy: number; cx: number; cz: number }
  | { kind: 'paint'; id: number; x: number; z: number; before: Snap; changed: boolean }
  | { kind: 'line'; id: number; ax: number; az: number; bx: number; bz: number }
  | { kind: 'pnew'; id: number; ax: number; az: number; bx: number; bz: number; before: Snap }
  | { kind: 'pmove'; id: number; index: number; ox: number; oz: number; before: Snap; moved: boolean }
  | { kind: 'phandle'; id: number; index: number; handle: PuddleHandle; before: Snap; moved: boolean };

interface Prefs {
  surface: PaintKind;
  tool: Tool;
  brush: number;
  grid: boolean;
  lastId: string | null;
}

const PREFS_KEY = 'gardenracer.designer.ui.v1';
const MAX_UNDO = 80;
const SAVE_DELAY_MS = 500;
const DEFAULT_AREA = BACK_GARDEN_INFO.width * BACK_GARDEN_INFO.depth;
const BIG_AREA = 1000;
const SIZE_PRESETS: Array<[number, number, string]> = [[16, 12, 'Small'], [28, 20, 'Back garden'], [40, 30, 'Big'], [50, 40, 'Huge']];
const SURFACE_KEYS: Record<string, PaintKind> = { Digit1: PAINT.grass, Digit2: PAINT.dirt, Digit3: PAINT.gravel, Numpad1: PAINT.grass, Numpad2: PAINT.dirt, Numpad3: PAINT.gravel };
const SURFACE_CLASS = ['lawn', 'dirt', 'gravel'];
/** modifier key name for labels (Cmd on Apple keyboards; both Ctrl and Cmd work everywhere) */
const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
const fmtM = (n: number) => (Number.isInteger(n) ? `${n}` : n.toFixed(1));
const fmtArea = (a: number) => `${Math.round(a).toLocaleString('en-US')} m²`;
const brushLabel = (r: number) => `${r < 1 ? r.toFixed(2) : r.toFixed(1)} m`;
/** brush slider position 0..1000 <-> radius (logarithmic: fine control of small brushes) */
const brushToSlider = (r: number) => Math.round((Math.log(r / BRUSH_MIN) / Math.log(BRUSH_MAX / BRUSH_MIN)) * 1000);
const sliderToBrush = (s: number) => roundBrush(BRUSH_MIN * Math.pow(BRUSH_MAX / BRUSH_MIN, s / 1000));
function roundBrush(r: number): number {
  const q = r < 1 ? 0.05 : 0.1;
  return Number(Math.min(BRUSH_MAX, Math.max(BRUSH_MIN, Math.round(r / q) * q)).toFixed(2));
}
const copyPuddle = (p: PuddleDef): PuddleDef => ({ x: p.x, z: p.z, rx: p.rx, rz: p.rz, rot: p.rot });

function loadPrefs(): Prefs {
  const d: Prefs = { surface: PAINT.dirt, tool: 'brush', brush: 0.6, grid: true, lastId: null };
  try {
    const o = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null') as Partial<Prefs> | null;
    if (!o || typeof o !== 'object') return d;
    if (o.surface === 0 || o.surface === 1 || o.surface === 2) d.surface = o.surface;
    if (o.tool === 'brush' || o.tool === 'line' || o.tool === 'puddle') d.tool = o.tool;
    if (Number.isFinite(o.brush)) d.brush = roundBrush(o.brush as number);
    if (typeof o.grid === 'boolean') d.grid = o.grid;
    if (typeof o.lastId === 'string') d.lastId = o.lastId;
  } catch {
    /* storage blocked: defaults */
  }
  return d;
}

let cssInjected = false;

export class GardenDesigner {
  isOpen = false;
  /** called when the designer opens / closes (Game disables driving input while open) */
  onOpenChange: ((open: boolean) => void) | null = null;
  /** the player wants to play a garden ('default' or a custom id); GardenStore.activeId is already set and saved */
  onPlay: ((gardenId: string) => void) | null = null;
  /** optional KeyboardEvent.code that also closes the designer while open (e.g. the key the game opens it with) */
  toggleKey: string | null = null;

  // DOM
  private root: HTMLDivElement | null = null;
  private canvas!: HTMLCanvasElement;
  private ctx!: CanvasRenderingContext2D;
  private mapEl!: HTMLDivElement;
  private nameInput!: HTMLInputElement;
  private chipsEl!: HTMLDivElement;
  private playBtn!: HTMLButtonElement;
  private listEl!: HTMLDivElement;
  private leftFoot!: HTMLDivElement;
  private optsEl!: HTMLDivElement;
  private barsEl!: HTMLDivElement;
  private vbarEl!: HTMLDivElement;
  private hintWrap!: HTMLDivElement;
  private hintEl!: HTMLDivElement;
  private toastEl!: HTMLDivElement;
  private zoomEl!: HTMLDivElement;
  private cardEl!: HTMLDivElement;
  private sideCustom!: HTMLDivElement;
  private sideBuiltin!: HTMLDivElement;
  private modalBg!: HTMLDivElement;
  private modalEl!: HTMLDivElement;
  private readonly sizeRange: Record<'w' | 'd', HTMLInputElement> = {} as Record<'w' | 'd', HTMLInputElement>;
  private readonly sizeNum: Record<'w' | 'd', HTMLInputElement> = {} as Record<'w' | 'd', HTMLInputElement>;
  private bumpRange!: HTMLInputElement;
  private brushRange: HTMLInputElement | null = null;

  // garden being edited (working copy; GardenStore holds the saved version). null = the built-in garden.
  private def: GardenDef | null = null;
  private selId: string = DEFAULT_GARDEN_ID;
  private readonly layer = new PaintLayer();
  private readonly histories = new Map<string, { undo: Snap[]; redo: Snap[] }>();
  private readonly thumbs = new Map<string, { key: string; canvas: HTMLCanvasElement }>();
  private saveTimer = 0;
  private saveState: 'saved' | 'pending' | 'error' = 'saved';

  // tools
  private readonly prefs = loadPrefs();
  private surface: PaintKind = this.prefs.surface;
  private tool: Tool = this.prefs.tool;
  private brush = this.prefs.brush;
  private showGrid = this.prefs.grid;
  private selPuddle = -1;
  private hoverPuddle = -1;
  private hoverHandle: PuddleHandle | null = null;
  private drag: Drag | null = null;
  private lastPaint: { x: number; z: number } | null = null;
  private spaceDown = false;
  /** live slider drags: state before the drag (one undo step per drag) */
  private sizeBase: { snap: Snap; grid: Grid } | null = null;
  private bumpBase: Snap | null = null;

  // view
  private readonly view: BoardView = { scale: 20, cx: 0, cz: 0, w: 800, h: 600 };
  private fitScale = 20;
  private fitTop = 132;
  private fitBottom = 66;
  private dpr = 1;
  private readonly cursor = { sx: 0, sy: 0, x: 0, z: 0, inside: false };
  private boardCache: HTMLCanvasElement | null = null;
  private readonly cacheKey: Array<number | boolean> = [];
  private raf = 0;
  private statsTimer = 0;
  private toastTimer = 0;
  private legendW = 0;

  // modal
  private modalKind: 'none' | 'confirm' | 'new' = 'none';
  private confirmAction: (() => void) | null = null;
  private newTpl = 'oval';
  private newW = 28;
  private newD = 20;
  private newThumbTimer = 0;
  /** the input event (if any) during which the designer was opened: never handled again as a designer shortcut */
  private openEvent: Event | null = null;

  constructor(private readonly container: HTMLElement) {
    window.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('keyup', this.onKeyUp, true);
    window.addEventListener('blur', () => {
      this.spaceDown = false;
      if (this.drag) this.endDrag(false);
    });
    // never lose work: flush the pending autosave when the page goes away or into the background
    const leave = () => {
      if (this.drag) this.endDrag(true);
      this.commitSliderDrags();
      this.flushSave();
    };
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') leave();
    });
  }

  // ---- public API ----------------------------------------------------------------------------------

  open(): void {
    if (this.isOpen) return;
    this.openEvent = (window as unknown as { event?: Event }).event ?? null;
    this.ensureDom();
    const customs = GardenStore.list();
    const has = (id: string | null) => !!id && customs.some((g) => g.id === id);
    const active = GardenStore.activeId;
    let id: string = DEFAULT_GARDEN_ID;
    if (this.def && has(this.def.id)) id = this.def.id;
    else if (has(active)) id = active;
    else if (has(this.prefs.lastId)) id = this.prefs.lastId!;
    else if (customs.length) id = customs[customs.length - 1].id;
    this.isOpen = true;
    this.root!.style.display = 'grid';
    this.layout();
    this.selectGarden(id);
    requestAnimationFrame(() => this.root?.classList.add('gd-open'));
    this.onOpenChange?.(true);
  }

  close(): void {
    if (!this.isOpen) return;
    if (this.drag) this.endDrag(true);
    this.commitSliderDrags();
    this.flushSave();
    this.closeModal();
    this.isOpen = false;
    if (this.root) {
      this.root.classList.remove('gd-open');
      this.root.style.display = 'none';
      // give the screen-sized canvases back while the game runs (open() sizes them again)
      this.canvas.width = this.canvas.height = 1;
      this.boardCache = null;
      this.cacheKey.length = 0;
      this.layer.releaseScratch();
    }
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    const ae = document.activeElement as HTMLElement | null;
    if (ae && this.root?.contains(ae)) ae.blur();
    this.onOpenChange?.(false);
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  /** Id of the garden shown ('default' = the built-in back garden). */
  get currentId(): string {
    return this.selId;
  }

  /** A copy of the custom garden being edited (paint up to date), or null for the built-in garden. */
  get editingDef(): GardenDef | null {
    if (!this.def) return null;
    return { ...this.def, paint: encodePaint(this.layer.grid.data), puddles: this.def.puddles.map(copyPuddle) };
  }

  /** Show a garden by id (custom id or 'default'). */
  selectGarden(id: string): void {
    if (this.drag) this.endDrag(true);
    this.commitSliderDrags();
    this.flushSave();
    const src = id === DEFAULT_GARDEN_ID ? null : GardenStore.get(id);
    this.selPuddle = -1;
    this.hoverPuddle = -1;
    this.lastPaint = null;
    if (!src) {
      this.def = null;
      this.selId = DEFAULT_GARDEN_ID;
    } else {
      this.def = { ...src, puddles: src.puddles.map((p) => clampPuddle(p, src.width, src.depth)) };
      this.selId = src.id;
      const g = makeGrid(src.width, src.depth);
      g.data = decodePaint(src.paint, g.w * g.h);
      this.layer.setGrid(g);
      this.def.paint = encodePaint(g.data);
      this.prefs.lastId = src.id;
      this.savePrefs();
    }
    this.saveState = 'saved';
    if (this.root) {
      this.renderAll();
      this.layout();
      this.fit();
    }
  }

  /** Create a custom garden from a template (see templates.ts ids) and select it. Returns its id. */
  createGarden(templateId: string, width: number, depth: number, name?: string): string {
    const sz = clampSize(width, depth);
    const tpl = TEMPLATE_BY_ID.get(templateId) ?? TEMPLATES[0];
    const res = tpl.build(sz.width, sz.depth);
    const def: GardenDef = {
      version: 1,
      id: GardenStore.newId(),
      name: (name ?? '').trim().slice(0, 60) || this.uniqueName('My garden'),
      width: sz.width,
      depth: sz.depth,
      paint: encodePaint(res.data),
      puddles: res.puddles.slice(0, MAX_PUDDLES).map((p) => clampPuddle(p, sz.width, sz.depth)),
      lamps: 'fence',
      bumpiness: res.bumpiness,
      updated: Date.now(),
    };
    GardenStore.save(def);
    if (!GardenStore.get(def.id)) this.toast('Could not save — the browser storage is full or blocked', true);
    this.selectGarden(def.id);
    return def.id;
  }

  undo(): void {
    this.stepHistory(true);
  }

  redo(): void {
    this.stepHistory(false);
  }

  /** Resize the edited garden (undoable). */
  setSize(width: number, depth: number): void {
    if (!this.def) return;
    this.commitSliderDrags();
    this.beginSizeDrag();
    this.applySize(width, depth);
    this.commitSliderDrags();
  }

  /** Write pending edits to GardenStore now. */
  flushSave(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = 0;
    }
    const d = this.def;
    if (this.saveState !== 'pending' || !d) return;
    d.updated = Date.now();
    GardenStore.save(d);
    const back = GardenStore.get(d.id);
    const ok = !!back && back.paint === d.paint && back.width === d.width && back.depth === d.depth && back.puddles.length === d.puddles.length;
    this.saveState = ok ? 'saved' : 'error';
    if (!ok) this.toast('Could not save — the browser storage is full or blocked', true);
    if (this.root) {
      this.renderChips();
      this.refreshThumb(d.id);
    }
  }

  // ---- DOM ------------------------------------------------------------------------------------------

  private ensureDom(): void {
    if (this.root) return;
    if (!cssInjected) {
      const st = document.createElement('style');
      st.textContent = DESIGNER_CSS;
      document.head.appendChild(st);
      cssInjected = true;
    }
    const r = document.createElement('div');
    r.className = 'gd-root';
    r.style.display = 'none';
    const surfBtn = (k: PaintKind, key: string) =>
      `<button class="gd-btn surf" data-surf="${k}" title="${SURFACE_NAMES[k]} (${key})"><span class="gd-sw ${SURFACE_CLASS[k]}"></span><span>${SURFACE_NAMES[k]}</span><span class="gd-kbd">${key}</span></button>`;
    const sizeField = (ax: 'w' | 'd', label: string, min: number, max: number, ref: number) => `
      <div class="gd-field"><label for="gd-${ax}">${label}</label>
        <div class="gd-rangewrap"><input id="gd-${ax}" type="range" class="gd-range" data-size="${ax}" min="${min}" max="${max}" step="0.5" aria-label="${label} (m)"/>
          <i class="gd-tick" style="left:calc(7px + (100% - 14px) * ${(ref - min) / (max - min)})" data-l="${ref}" title="Back garden: ${ref} m"></i></div>
        <div class="gd-num"><input type="number" data-sizen="${ax}" min="${min}" max="${max}" step="0.5" aria-label="${label} in metres"/><span>m</span></div>
      </div>`;
    r.innerHTML = `
      <div class="gd-head">
        <div class="gd-brand">${ICONS.brand}<span>Garden designer</span></div>
        <input class="gd-name" spellcheck="false" maxlength="48" aria-label="Garden name" />
        <div class="gd-chips"></div>
        <button class="gd-btn primary" data-act="play" title="Save and play this garden (the game reloads)">${ICONS.play}<span>Play this garden</span></button>
        <button class="gd-btn ghost" data-act="close" title="Close (Esc)">${ICONS.close}<span class="gd-kbd">Esc</span></button>
      </div>
      <div class="gd-left">
        <div class="gd-sec-h"><span>Gardens</span><button class="gd-btn sm ghost" data-act="new" title="New garden (N)">${ICONS.newg}<span>New</span></button></div>
        <div class="gd-scroll gd-list"></div>
        <div class="gd-foot"></div>
      </div>
      <div class="gd-map">
        <canvas class="gd-canvas"></canvas>
        <div class="gd-bars">
          <div class="gd-bar gd-tools">
            ${surfBtn(PAINT.grass, '1')}${surfBtn(PAINT.dirt, '2')}${surfBtn(PAINT.gravel, '3')}
            <div class="gd-sep"></div>
            <button class="gd-btn" data-tool="brush" title="Brush — drag to paint (B)">${ICONS.brush}<span class="gd-tl">Brush</span></button>
            <button class="gd-btn" data-tool="line" title="Straight strip — drag to lay a track (L)">${ICONS.line}<span class="gd-tl">Line</span></button>
            <button class="gd-btn" data-tool="puddle" title="Puddles — draw, move, resize (P)">${ICONS.puddle}<span class="gd-tl">Puddle</span></button>
            <div class="gd-sep"></div>
            <button class="gd-btn icon" data-act="undo" title="Undo (${MOD}+Z)">${ICONS.undo}</button>
            <button class="gd-btn icon" data-act="redo" title="Redo (${MOD}+Shift+Z)">${ICONS.redo}</button>
          </div>
          <div class="gd-bar gd-opts"></div>
        </div>
        <div class="gd-vbar">
          <div class="gd-zoom" title="Zoom (0 fits the garden)"></div>
          <button class="gd-btn icon" data-act="zoomin" title="Zoom in (+)">${ICONS.plus}</button>
          <button class="gd-btn icon" data-act="zoomout" title="Zoom out (-)">${ICONS.minus}</button>
          <button class="gd-btn icon" data-act="fit" title="Fit the garden (0)">${ICONS.fit}</button>
          <button class="gd-btn icon" data-act="grid" title="Metre grid (G)">${ICONS.grid}</button>
        </div>
        <div class="gd-hintwrap"><div class="gd-hint"><div class="gd-hint-t"></div></div></div>
        <div class="gd-toast"></div>
        <div class="gd-card"></div>
      </div>
      <div class="gd-right">
        <div class="gd-scroll gd-side-custom" style="padding:0">
          <div class="gd-sec">
            <div class="gd-sec-h"><span>Size</span><span class="gd-count" data-o="dims"></span></div>
            ${sizeField('w', 'Width', GARDEN_LIMITS.minWidth, GARDEN_LIMITS.maxWidth, BACK_GARDEN_INFO.width)}
            ${sizeField('d', 'Depth', GARDEN_LIMITS.minDepth, GARDEN_LIMITS.maxDepth, BACK_GARDEN_INFO.depth)}
            <div class="gd-presets">${SIZE_PRESETS.map(([w, d, n]) => `<button class="gd-pill" data-preset="${w}x${d}" title="${n}: ${w} × ${d} m">${w}×${d}</button>`).join('')}</div>
            <div class="gd-area"><b data-o="area"></b><span data-o="areacmp"></span></div>
            <div class="gd-note warn" data-o="bignote" style="display:none">${ICONS.warn}<span>Large gardens take longer to load and use more memory.</span></div>
          </div>
          <div class="gd-sec">
            <div class="gd-sec-h"><span>Surfaces</span></div>
            <div class="gd-cover" data-o="cover"></div>
            <div class="gd-legend" data-o="legend"></div>
          </div>
          <div class="gd-sec">
            <div class="gd-sec-h"><span>Puddles</span><span class="gd-count" data-o="pcount"></span></div>
            <div data-o="plist"></div>
          </div>
          <div class="gd-sec">
            <div class="gd-sec-h"><span>Lamp posts</span></div>
            <div class="gd-seg" data-o="lamps">
              <button data-lamps="fence">${ICONS.lamp}Along the fence</button>
              <button data-lamps="none">${ICONS.noLamp}None</button>
            </div>
            <div class="gd-note" data-o="lamphint">${ICONS.info}<span></span></div>
          </div>
          <div class="gd-sec">
            <div class="gd-sec-h"><span>Ground bumpiness</span><span class="gd-bumpv" data-o="bumpv"></span></div>
            <div class="gd-rangewrap"><input type="range" class="gd-range" data-o="bump" min="0" max="1" step="0.05" aria-label="Ground bumpiness"/></div>
            <div class="gd-scale"><span>Flat</span><span>Gentle</span><span>Rolling</span></div>
          </div>
          <div class="gd-sec">
            <div class="gd-sec-h"><span>Shortcuts</span></div>
            <div class="gd-keys">
              <span><span class="gd-kbd">1</span><span class="gd-kbd">2</span><span class="gd-kbd">3</span></span><span>Lawn · Dirt · Gravel</span>
              <span><span class="gd-kbd">B</span><span class="gd-kbd">L</span><span class="gd-kbd">P</span></span><span>Brush · Line · Puddle</span>
              <span><span class="gd-kbd">F</span></span><span>Fill the garden with the surface</span>
              <span><span class="gd-kbd">[</span><span class="gd-kbd">]</span></span><span>Brush size</span>
              <span><span class="gd-kbd">Shift</span></span><span>click: straight line · line: snap angle</span>
              <span><span class="gd-kbd">Space</span></span><span>drag to pan (or right-drag) · wheel zooms</span>
              <span><span class="gd-kbd">${MOD}</span><span class="gd-kbd">Z</span></span><span>Undo · with Shift: redo</span>
              <span><span class="gd-kbd">Del</span></span><span>Delete the selected puddle</span>
            </div>
          </div>
        </div>
        <div class="gd-scroll gd-side-builtin" style="padding:0;display:none"></div>
      </div>
      <div class="gd-modal-bg"><div class="gd-modal"></div></div>`;
    this.container.appendChild(r);
    this.root = r;
    const q = <T extends Element>(s: string) => r.querySelector(s) as T;
    this.canvas = q<HTMLCanvasElement>('.gd-canvas');
    this.ctx = this.canvas.getContext('2d')!;
    this.mapEl = q<HTMLDivElement>('.gd-map');
    this.nameInput = q<HTMLInputElement>('.gd-name');
    this.chipsEl = q<HTMLDivElement>('.gd-chips');
    this.playBtn = q<HTMLButtonElement>('[data-act="play"]');
    this.listEl = q<HTMLDivElement>('.gd-list');
    this.leftFoot = q<HTMLDivElement>('.gd-left .gd-foot');
    this.optsEl = q<HTMLDivElement>('.gd-opts');
    this.barsEl = q<HTMLDivElement>('.gd-bars');
    this.vbarEl = q<HTMLDivElement>('.gd-vbar');
    this.hintWrap = q<HTMLDivElement>('.gd-hintwrap');
    this.hintEl = q<HTMLDivElement>('.gd-hint-t');
    this.toastEl = q<HTMLDivElement>('.gd-toast');
    this.zoomEl = q<HTMLDivElement>('.gd-zoom');
    this.cardEl = q<HTMLDivElement>('.gd-card');
    this.sideCustom = q<HTMLDivElement>('.gd-side-custom');
    this.sideBuiltin = q<HTMLDivElement>('.gd-side-builtin');
    this.modalBg = q<HTMLDivElement>('.gd-modal-bg');
    this.modalEl = q<HTMLDivElement>('.gd-modal');
    for (const ax of ['w', 'd'] as const) {
      this.sizeRange[ax] = q<HTMLInputElement>(`[data-size="${ax}"]`);
      this.sizeNum[ax] = q<HTMLInputElement>(`[data-sizen="${ax}"]`);
    }
    this.bumpRange = q<HTMLInputElement>('[data-o="bump"]');

    r.addEventListener('keydown', this.onRootKeyDown);
    // clicks on buttons never keep focus (Space pans, and must not re-click the last button)
    r.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      const b = t.closest<HTMLElement>('[data-act],[data-tool],[data-surf],[data-lamps],[data-preset],[data-tpl]');
      if (!b || !r.contains(b)) return;
      if (b instanceof HTMLButtonElement && (e as MouseEvent).detail > 0) b.blur();
      if (b.dataset.tool) this.setTool(b.dataset.tool as Tool);
      else if (b.dataset.surf) this.setSurface(Number(b.dataset.surf) as PaintKind);
      else if (b.dataset.lamps) this.setLamps(b.dataset.lamps === 'none' ? 'none' : 'fence');
      else if (b.dataset.preset) {
        const [w, d] = b.dataset.preset.split('x').map(Number);
        this.setSize(w, d);
        this.fit();
      } else if (b.dataset.tpl) {
        this.newTpl = b.dataset.tpl;
        this.modalEl.querySelectorAll('.gd-tpl').forEach((el) => el.classList.toggle('on', (el as HTMLElement).dataset.tpl === this.newTpl));
      } else this.onAction(b.dataset.act!);
    });
    this.nameInput.addEventListener('change', () => this.renameFromInput());
    this.nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        this.renameFromInput();
        this.nameInput.blur();
      } else if (e.key === 'Escape') {
        this.nameInput.value = this.def?.name ?? BACK_GARDEN_INFO.name;
      }
    });
    this.modalBg.addEventListener('pointerdown', (e) => {
      if (e.target === this.modalBg) this.closeModal();
    });

    // garden list
    this.listEl.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-garden]');
      if (!row || (e.target as HTMLElement).closest('input')) return;
      const id = row.dataset.garden!;
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-gact]')?.dataset.gact;
      if (act === 'rename') this.startRename(id);
      else if (act === 'dup') this.duplicate(id);
      else if (act === 'del') this.askDelete(id);
      else if (id !== this.selId) this.selectGarden(id);
    });
    this.listEl.addEventListener('dblclick', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-garden]');
      if (row && row.dataset.garden !== DEFAULT_GARDEN_ID && (e.target as HTMLElement).closest('.gd-gname')) this.startRename(row.dataset.garden!);
    });

    // size
    for (const ax of ['w', 'd'] as const) {
      const rg = this.sizeRange[ax];
      rg.addEventListener('input', () => {
        this.beginSizeDrag();
        this.applySize(ax === 'w' ? Number(rg.value) : this.def!.width, ax === 'd' ? Number(rg.value) : this.def!.depth);
      });
      rg.addEventListener('change', () => {
        this.commitSliderDrags();
        this.fit();
      });
      rg.addEventListener('pointerup', () => rg.blur());
      const num = this.sizeNum[ax];
      num.addEventListener('change', () => {
        if (!this.def) return;
        const v = Number(num.value);
        if (!Number.isFinite(v)) {
          this.renderSize();
          return;
        }
        this.setSize(ax === 'w' ? v : this.def.width, ax === 'd' ? v : this.def.depth);
        this.fit();
      });
      num.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') num.blur();
      });
    }
    // bumpiness
    this.bumpRange.addEventListener('input', () => {
      if (!this.def) return;
      if (!this.bumpBase) this.bumpBase = this.snap();
      this.def.bumpiness = Number(this.bumpRange.value);
      this.renderBump();
      this.requestDraw();
    });
    this.bumpRange.addEventListener('change', () => this.commitSliderDrags());
    this.bumpRange.addEventListener('pointerup', () => this.bumpRange.blur());
    // puddle list
    q<HTMLDivElement>('[data-o="plist"]').addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-puddle]');
      if (!row) return;
      const i = Number(row.dataset.puddle);
      if ((e.target as HTMLElement).closest('[data-pdel]')) this.deletePuddle(i);
      else {
        this.selPuddle = i;
        if (this.tool !== 'puddle') this.setTool('puddle');
        else this.renderPuddles();
        this.requestDraw();
      }
    });

    // map interaction
    const c = this.canvas;
    c.addEventListener('pointerdown', this.onPointerDown);
    c.addEventListener('pointermove', this.onPointerMove);
    c.addEventListener('pointerup', this.onPointerUp);
    c.addEventListener('pointercancel', this.onPointerCancel);
    c.addEventListener('lostpointercapture', (e) => {
      if (this.drag && this.drag.id === e.pointerId) this.endDrag(true);
    });
    c.addEventListener('pointerleave', () => {
      this.cursor.inside = false;
      this.hoverPuddle = -1;
      this.hoverHandle = null;
      this.requestDraw();
    });
    c.addEventListener('wheel', this.onWheel, { passive: false });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    new ResizeObserver(() => {
      if (!this.isOpen) return;
      this.layout();
      this.requestDraw();
    }).observe(this.mapEl);
  }

  private onAction(act: string): void {
    switch (act) {
      case 'close':
        this.close();
        break;
      case 'play':
        this.play();
        break;
      case 'undo':
        this.undo();
        break;
      case 'redo':
        this.redo();
        break;
      case 'fill':
        this.fillGarden();
        break;
      case 'zoomin':
        this.zoomBy(1.4, this.view.w / 2, this.view.h / 2);
        break;
      case 'zoomout':
        this.zoomBy(1 / 1.4, this.view.w / 2, this.view.h / 2);
        break;
      case 'fit':
        this.fit();
        this.requestDraw();
        break;
      case 'grid':
        this.toggleGrid();
        break;
      case 'new':
        this.openNew();
        break;
      case 'dup':
        if (this.def) this.duplicate(this.def.id);
        break;
      case 'del':
        if (this.def) this.askDelete(this.def.id);
        break;
      case 'pdel':
        if (this.selPuddle >= 0) this.deletePuddle(this.selPuddle);
        break;
      case 'modal-close':
        this.closeModal();
        break;
      case 'modal-ok':
        this.modalOk();
        break;
    }
  }

  // ---- rendering of panels ----------------------------------------------------------------------------

  private renderAll(): void {
    const custom = !!this.def;
    this.cardEl.classList.toggle('show', !custom);
    this.barsEl.style.display = custom ? '' : 'none';
    this.vbarEl.style.display = custom ? '' : 'none';
    this.hintWrap.style.display = custom ? '' : 'none';
    this.sideCustom.style.display = custom ? '' : 'none';
    this.sideBuiltin.style.display = custom ? 'none' : '';
    this.nameInput.disabled = !custom;
    this.nameInput.value = this.def?.name ?? BACK_GARDEN_INFO.name;
    this.nameInput.title = custom ? 'Rename this garden' : 'The built-in garden cannot be renamed';
    if (!custom) this.renderCard();
    this.renderList();
    this.renderFoot();
    this.renderChips();
    this.renderToolbar();
    this.renderSide();
    this.renderHint();
    this.requestDraw();
  }

  private renderList(): void {
    const customs = GardenStore.list();
    const active = GardenStore.activeId;
    const rows: string[] = [];
    const row = (id: string, name: string, sub: string, tags: string, actions: string) =>
      `<div class="gd-garden${id === this.selId ? ' sel' : ''}" data-garden="${esc(id)}">
        <div class="gd-thumb" data-thumb="${esc(id)}"></div>
        <div style="min-width:0"><div class="gd-gname"><span>${esc(name)}</span></div><div class="gd-gsub"><span>${sub}</span>${tags}</div></div>
        ${actions}</div>`;
    const live = (id: string) => (id === active ? '<span class="gd-tag live" title="The game is running this garden">PLAYING</span>' : '');
    rows.push(row(DEFAULT_GARDEN_ID, BACK_GARDEN_INFO.name, `28 × 20 m`, `${live(DEFAULT_GARDEN_ID)}<span class="gd-tag builtin">BUILT-IN</span>`, ''));
    for (const g of customs) {
      const name = g.id === this.def?.id ? this.def.name : g.name;
      const w = g.id === this.def?.id ? this.def.width : g.width;
      const d = g.id === this.def?.id ? this.def.depth : g.depth;
      rows.push(
        row(g.id, name, `${fmtM(w)} × ${fmtM(d)} m`, live(g.id), `<div class="gd-gact">
          <button class="gd-btn" data-gact="rename" title="Rename">${ICONS.pencil}</button>
          <button class="gd-btn" data-gact="dup" title="Duplicate">${ICONS.copy}</button>
          <button class="gd-btn danger" data-gact="del" title="Delete">${ICONS.trash}</button></div>`),
      );
    }
    if (!customs.length) {
      rows.push(`<div class="gd-cta"><b>Design your own garden.</b> Pick a size, paint lawn, dirt and gravel, add puddles — no trees or sheds in the way.
        <button class="gd-btn primary" data-act="new">${ICONS.newg}<span>New garden</span></button></div>`);
    }
    this.listEl.innerHTML = rows.join('');
    // thumbnails
    this.listEl.querySelectorAll<HTMLElement>('[data-thumb]').forEach((el) => {
      const id = el.dataset.thumb!;
      if (id === DEFAULT_GARDEN_ID) el.innerHTML = backGardenSvg('gdl');
      else {
        const g = customs.find((x) => x.id === id);
        if (g) el.appendChild(this.thumbFor(g));
      }
    });
  }

  private thumbFor(g: GardenDef): HTMLCanvasElement {
    const live = this.def && this.def.id === g.id ? this.def : g;
    const key = `${live.updated}|${live.width}|${live.depth}|${live.paint.length}|${live.puddles.length}`;
    const hit = this.thumbs.get(g.id);
    if (hit && hit.key === key) return hit.canvas;
    let grid: Grid;
    if (this.def && this.def.id === g.id) grid = this.layer.grid;
    else {
      grid = makeGrid(g.width, g.depth);
      grid.data = decodePaint(g.paint, grid.w * grid.h);
    }
    const cv = renderThumb(grid, live.puddles, 58 * 2, 42 * 2, hit?.canvas);
    cv.style.width = '58px';
    cv.style.height = '42px';
    this.thumbs.set(g.id, { key, canvas: cv });
    return cv;
  }

  private refreshThumb(id: string): void {
    if (!this.def || this.def.id !== id) return;
    this.thumbFor(this.def);
    const slot = this.listEl.querySelector<HTMLElement>(`[data-thumb="${CSS.escape(id)}"]`);
    const cv = this.thumbs.get(id)?.canvas;
    if (slot && cv && cv.parentElement !== slot) {
      slot.innerHTML = '';
      slot.appendChild(cv);
    }
  }

  private renderFoot(): void {
    const custom = !!this.def;
    this.leftFoot.innerHTML = `
      <button class="gd-btn wide" data-act="new">${ICONS.newg}<span>New garden</span><span class="gd-kbd">N</span></button>
      <button class="gd-btn" data-act="dup" ${custom ? '' : 'disabled'} title="Make a copy of this garden">${ICONS.copy}<span>Duplicate</span></button>
      <button class="gd-btn danger" data-act="del" ${custom ? '' : 'disabled'} title="Delete this garden">${ICONS.trash}<span>Delete</span></button>`;
  }

  private renderChips(): void {
    if (!this.root) return;
    const chips: string[] = [];
    const playing = GardenStore.activeId === this.selId;
    const d = this.def;
    if (d) {
      chips.push(`<span class="gd-chip">${fmtM(d.width)} × ${fmtM(d.depth)} m</span>`);
      if (this.saveState === 'error') chips.push(`<span class="gd-chip bad" title="The browser refused to store the garden">${ICONS.warn}Not saved</span>`);
      else if (this.saveState === 'pending') chips.push(`<span class="gd-chip">Saving…</span>`);
      else chips.push(`<span class="gd-chip good" title="Every change is saved automatically">${ICONS.check}Saved</span>`);
      if (playing) chips.push(`<span class="gd-chip active" title="Press Play to reload the game with your latest changes"><span class="gd-dot"></span>Playing now</span>`);
    } else {
      chips.push(`<span class="gd-chip">28 × 20 m</span><span class="gd-chip">Built-in · read only</span>`);
      if (playing) chips.push(`<span class="gd-chip active"><span class="gd-dot"></span>Playing now</span>`);
    }
    this.chipsEl.innerHTML = chips.join('');
    const label = d ? (playing ? 'Play with changes' : 'Play this garden') : 'Play the back garden';
    this.playBtn.innerHTML = `${ICONS.play}<span>${label}</span>`;
    this.playBtn.title = 'Save and play this garden (the game reloads)';
  }

  private renderCard(): void {
    const f = BACK_GARDEN_INFO;
    const playing = GardenStore.activeId === DEFAULT_GARDEN_ID;
    this.cardEl.innerHTML = `<div class="gd-card-in">
      <div class="gd-card-pic">${backGardenSvg('gdc')}</div>
      <h2>${esc(f.name)} <span class="gd-tag builtin">BUILT-IN</span>${playing ? '<span class="gd-tag live">PLAYING</span>' : ''}</h2>
      <p>${esc(f.blurb)} It is built in and can’t be edited — design your own garden for obstacle-free fun.</p>
      <div class="gd-row">
        <button class="gd-btn primary" data-act="play">${ICONS.play}<span>Play the back garden</span></button>
        <button class="gd-btn" data-act="new">${ICONS.newg}<span>Design your own</span></button>
        <span class="gd-note">Custom gardens are obstacle-free</span>
      </div></div>`;
    this.sideBuiltin.innerHTML = `
      <div class="gd-sec"><div class="gd-sec-h"><span>Built-in garden</span></div>
        <div class="gd-area"><b>28 × 20 m</b><span>${fmtArea(DEFAULT_AREA)}</span></div>
        <div class="gd-note">${ICONS.info}<span>The authored back garden is read-only. Make your own with <b style="color:var(--gd-text)">New garden</b> — any size from ${GARDEN_LIMITS.minWidth} × ${GARDEN_LIMITS.minDepth} m up to ${GARDEN_LIMITS.maxWidth} × ${GARDEN_LIMITS.maxDepth} m.</span></div>
      </div>
      <div class="gd-sec"><div class="gd-sec-h"><span>In this garden</span></div>
        <div class="gd-feat">${f.features.map(([a, b]) => `<div>${esc(a)}</div><div>${esc(b)}</div>`).join('')}</div>
      </div>`;
  }

  private renderToolbar(): void {
    if (!this.root) return;
    this.root.querySelectorAll<HTMLElement>('[data-surf]').forEach((b) => b.classList.toggle('on', Number(b.dataset.surf) === this.surface && this.tool !== 'puddle'));
    this.root.querySelectorAll<HTMLElement>('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === this.tool));
    this.root.querySelector('[data-act="grid"]')?.classList.toggle('on', this.showGrid);
    this.renderUndoButtons();
    this.renderOpts();
  }

  private renderUndoButtons(): void {
    if (!this.root) return;
    const h = this.def ? this.histories.get(this.def.id) : undefined;
    (this.root.querySelector('[data-act="undo"]') as HTMLButtonElement).disabled = !h?.undo.length;
    (this.root.querySelector('[data-act="redo"]') as HTMLButtonElement).disabled = !h?.redo.length;
  }

  private renderOpts(): void {
    const o = this.optsEl;
    if (this.tool === 'puddle') {
      const n = this.def?.puddles.length ?? 0;
      const sel = this.selPuddle >= 0 && this.def ? this.def.puddles[this.selPuddle] : null;
      o.innerHTML = `<span class="gd-sw water"></span><span><b>${n}</b> of ${MAX_PUDDLES} puddles</span>
        ${sel ? `<div class="gd-sep"></div><span>Selected: <b>${(sel.rx * 2).toFixed(1)} × ${(sel.rz * 2).toFixed(1)} m</b></span>
        <button class="gd-btn sm danger" data-act="pdel" title="Delete the selected puddle (Del)">${ICONS.trash}<span>Delete</span></button>` : ''}`;
      this.brushRange = null;
      return;
    }
    if (!this.brushRange) {
      o.innerHTML = `<span class="gd-sl">Brush</span>
        <div class="gd-rangewrap"><input type="range" class="gd-range" data-o="brush" min="0" max="1000" step="1" aria-label="Brush size"/></div>
        <span class="gd-val" data-o="brushv"></span>
        <div class="gd-sep"></div>
        <button class="gd-btn sm" data-act="fill" title="Fill the whole garden with the selected surface (F)">${ICONS.fill}<span data-o="filll"></span><span class="gd-kbd">F</span></button>`;
      const rg = o.querySelector<HTMLInputElement>('[data-o="brush"]')!;
      rg.addEventListener('input', () => {
        this.brush = sliderToBrush(Number(rg.value));
        this.renderBrush(false);
        this.requestDraw();
      });
      rg.addEventListener('change', () => this.savePrefs());
      rg.addEventListener('pointerup', () => rg.blur());
      this.brushRange = rg;
    }
    this.renderBrush(true);
  }

  private renderBrush(moveSlider: boolean): void {
    if (!this.brushRange) return;
    if (moveSlider) this.brushRange.value = String(brushToSlider(this.brush));
    this.brushRange.style.setProperty('--p', `${Number(this.brushRange.value) / 10}%`);
    const v = this.optsEl.querySelector('[data-o="brushv"]');
    if (v) v.textContent = brushLabel(this.brush);
    const f = this.optsEl.querySelector('[data-o="filll"]');
    if (f) f.textContent = `Fill with ${SURFACE_NAMES[this.surface].toLowerCase()}`;
  }

  private renderSide(): void {
    if (!this.def) return;
    this.renderSize();
    this.renderStats();
    this.renderPuddles();
    this.renderLamps();
    this.renderBump();
  }

  private renderSize(): void {
    const d = this.def;
    if (!d || !this.root) return;
    for (const ax of ['w', 'd'] as const) {
      const v = ax === 'w' ? d.width : d.depth;
      const rg = this.sizeRange[ax];
      if (document.activeElement !== rg || !this.sizeBase) rg.value = String(v);
      const lo = Number(rg.min);
      const hi = Number(rg.max);
      rg.style.setProperty('--p', `${((v - lo) / (hi - lo)) * 100}%`);
      if (document.activeElement !== this.sizeNum[ax]) this.sizeNum[ax].value = v.toFixed(1);
    }
    const area = d.width * d.depth;
    const o = (k: string) => this.root!.querySelector<HTMLElement>(`[data-o="${k}"]`)!;
    o('dims').textContent = `${fmtM(d.width)} × ${fmtM(d.depth)} m`;
    o('area').textContent = fmtArea(area);
    const ratio = area / DEFAULT_AREA;
    o('areacmp').textContent = Math.abs(ratio - 1) < 0.02 ? 'same as the back garden' : `${ratio < 1 ? ratio.toFixed(2) : ratio.toFixed(1)}× the back garden`;
    o('bignote').style.display = area > BIG_AREA ? '' : 'none';
    this.root.querySelectorAll<HTMLElement>('[data-preset]').forEach((b) => b.classList.toggle('on', b.dataset.preset === `${d.width}x${d.depth}`));
  }

  /** Coverage bar + legend (throttled while painting). */
  private renderStats(): void {
    const d = this.def;
    if (!d || !this.root) return;
    const total = this.layer.grid.data.length || 1;
    const area = d.width * d.depth;
    const water = Math.min(area, d.puddles.reduce((s, p) => s + puddleArea(p), 0));
    const k = 1 - water / area;
    const pct = this.layer.counts.map((c) => (c / total) * 100);
    const cover = this.root.querySelector<HTMLElement>('[data-o="cover"]')!;
    cover.innerHTML =
      pct.map((p, i) => `<i style="width:${(p * k).toFixed(2)}%;background:${SURFACE_CSS[i]}" title="${SURFACE_NAMES[i]}"></i>`).join('') +
      `<i style="width:${((water / area) * 100).toFixed(2)}%;background:var(--gd-water)" title="Water"></i>`;
    const legend = this.root.querySelector<HTMLElement>('[data-o="legend"]')!;
    legend.innerHTML =
      pct.map((p, i) => `<span class="gd-sw ${SURFACE_CLASS[i]}"></span><span>${SURFACE_NAMES[i]}</span><span class="gd-pct">${p < 0.5 && p > 0 ? '<1' : Math.round(p)}%</span><span class="gd-m2">${fmtArea((p / 100) * area)}</span>`).join('') +
      `<span class="gd-sw water"></span><span>Water</span><span class="gd-pct">${d.puddles.length ? `${d.puddles.length}×` : '—'}</span><span class="gd-m2">${water ? `${water.toFixed(1)} m²` : ''}</span>`;
  }

  private scheduleStats(): void {
    if (this.statsTimer) return;
    this.statsTimer = window.setTimeout(() => {
      this.statsTimer = 0;
      this.renderStats();
    }, 150);
  }

  private renderPuddles(): void {
    const d = this.def;
    if (!d || !this.root) return;
    this.root.querySelector<HTMLElement>('[data-o="pcount"]')!.textContent = `${d.puddles.length} / ${MAX_PUDDLES}`;
    const list = this.root.querySelector<HTMLElement>('[data-o="plist"]')!;
    if (!d.puddles.length) {
      list.innerHTML = `<div class="gd-empty">No puddles yet. Pick <b>Puddle</b> (<span class="gd-kbd">P</span>) and drag on the map — the car splashes through them.</div>`;
    } else {
      list.innerHTML = d.puddles
        .map((p, i) => `<div class="gd-puddle${i === this.selPuddle ? ' sel' : ''}" data-puddle="${i}"><span class="gd-sw water" style="width:12px;height:12px"></span>
          <span>Puddle ${i + 1}<small>${(p.rx * 2).toFixed(1)} × ${(p.rz * 2).toFixed(1)} m</small></span>
          <button class="gd-btn" data-pdel title="Delete puddle">${ICONS.trash}</button></div>`)
        .join('');
    }
    if (this.tool === 'puddle') this.renderOpts();
  }

  private renderLamps(): void {
    const d = this.def;
    if (!d || !this.root) return;
    this.root.querySelectorAll<HTMLElement>('[data-lamps]').forEach((b) => b.classList.toggle('on', b.dataset.lamps === d.lamps));
    const hint = this.root.querySelector<HTMLElement>('[data-o="lamphint"] span')!;
    hint.textContent =
      d.lamps === 'fence'
        ? 'Lamp posts stand just inside the fence and light the garden after dusk — needed for night riding. They are thin posts at the very edge: mind them when you race along the fence.'
        : 'No lamps: nothing at all in the way, but at night only the car’s headlights light the garden. Pick “Along the fence” for night riding.';
  }

  private renderBump(): void {
    const d = this.def;
    if (!d || !this.root) return;
    if (document.activeElement !== this.bumpRange || !this.bumpBase) this.bumpRange.value = String(d.bumpiness);
    this.bumpRange.style.setProperty('--p', `${d.bumpiness * 100}%`);
    const word = d.bumpiness < 0.05 ? 'flat' : d.bumpiness < 0.35 ? 'gentle' : d.bumpiness < 0.7 ? 'bumpy' : 'rolling';
    this.root.querySelector<HTMLElement>('[data-o="bumpv"]')!.textContent = `${d.bumpiness.toFixed(2)} · ${word}`;
  }

  private renderHint(): void {
    if (!this.def) return;
    const sname = SURFACE_NAMES[this.surface].toLowerCase();
    let h: string;
    const d = this.drag;
    if (this.spaceDown || d?.kind === 'pan') h = 'Drag to <b>pan</b> · wheel zooms · <b>0</b> fits the garden';
    else if (this.tool === 'brush') h = `Drag to paint <b>${sname}</b> · <b>Shift</b>-click: straight line · <b>[ ]</b> brush size · <b>1 2 3</b> lawn / dirt / gravel · <b>L</b> line · <b>P</b> puddles · <b>F</b> fill`;
    else if (this.tool === 'line') {
      h = d?.kind === 'line'
        ? `Release to lay the strip · hold <b>Shift</b> to snap the angle · <b>Esc</b> cancels`
        : `Drag to lay a straight <b>${sname}</b> strip ${(this.brush * 2).toFixed(1)} m wide — quick tracks · <b>[ ]</b> width · <b>B</b> brush · <b>P</b> puddles`;
    } else {
      const n = this.def.puddles.length;
      if (d?.kind === 'pnew') h = 'Release to place the puddle · its dip is 0.8 – 6 m across';
      else if (this.selPuddle >= 0) h = 'Drag the puddle to move it · square handles resize · the yellow one rotates (<b>Shift</b> snaps) · <b>Del</b> removes · arrows nudge';
      else if (n >= MAX_PUDDLES) h = `That’s the maximum of ${MAX_PUDDLES} puddles — click one to edit it, or delete one to add another`;
      else h = 'Drag on the map to draw a <b>puddle</b> (or click for a small one) · click a puddle to move, resize or rotate it · <b>B</b> back to painting';
    }
    this.hintEl.innerHTML = h;
  }

  // ---- tools --------------------------------------------------------------------------------------------

  private setTool(t: Tool): void {
    if (this.drag && this.drag.kind !== 'pan') this.endDrag(true);
    this.tool = t;
    if (t !== 'puddle') this.selPuddle = -1;
    this.prefs.tool = t;
    this.savePrefs();
    this.renderToolbar();
    this.renderPuddles();
    this.renderHint();
    this.updateCursorStyle();
    this.requestDraw();
  }

  private setSurface(k: PaintKind): void {
    this.surface = k;
    if (this.tool === 'puddle') this.setTool('brush');
    this.prefs.surface = k;
    this.savePrefs();
    this.renderToolbar();
    this.renderHint();
    this.requestDraw();
  }

  private setBrush(r: number): void {
    this.brush = roundBrush(r);
    this.prefs.brush = this.brush;
    this.savePrefs();
    this.renderBrush(true);
    this.renderHint();
    this.requestDraw();
  }

  private toggleGrid(): void {
    this.showGrid = !this.showGrid;
    this.prefs.grid = this.showGrid;
    this.savePrefs();
    this.renderToolbar();
    this.requestDraw();
  }

  private setLamps(v: 'none' | 'fence'): void {
    const d = this.def;
    if (!d || d.lamps === v) return;
    const before = this.snap();
    d.lamps = v;
    this.commit(before, false);
  }

  private fillGarden(): void {
    if (!this.def) return;
    if (this.drag) this.endDrag(true);
    const before = this.snap();
    if (!this.layer.fill(this.surface)) {
      this.toast(`The garden is already all ${SURFACE_NAMES[this.surface].toLowerCase()}`);
      return;
    }
    this.commit(before, true);
    this.toast(`Filled with ${SURFACE_NAMES[this.surface].toLowerCase()} — ${MOD}+Z undoes it`);
  }

  // ---- history / commit / save ----------------------------------------------------------------------

  private snap(): Snap {
    const d = this.def!;
    return { width: d.width, depth: d.depth, paint: d.paint, puddles: d.puddles.map(copyPuddle), lamps: d.lamps, bumpiness: d.bumpiness };
  }

  private history(): { undo: Snap[]; redo: Snap[] } {
    const id = this.def!.id;
    let h = this.histories.get(id);
    if (!h) {
      h = { undo: [], redo: [] };
      this.histories.set(id, h);
    }
    return h;
  }

  /** An edit finished: record `before` for undo, bring def.paint up to date, autosave, refresh. */
  private commit(before: Snap | null, paintChanged: boolean): void {
    const d = this.def;
    if (!d) return;
    if (paintChanged) d.paint = encodePaint(this.layer.grid.data);
    if (before) {
      const h = this.history();
      h.undo.push(before);
      if (h.undo.length > MAX_UNDO) h.undo.shift();
      h.redo.length = 0;
    }
    this.scheduleSave();
    this.renderUndoButtons();
    this.renderSide();
    this.renderHint();
    this.requestDraw();
  }

  private stepHistory(isUndo: boolean): void {
    const d = this.def;
    if (!d) return;
    if (this.drag) this.endDrag(true);
    this.commitSliderDrags();
    const h = this.history();
    const from = isUndo ? h.undo : h.redo;
    const to = isUndo ? h.redo : h.undo;
    const s = from.pop();
    if (!s) {
      this.toast(isUndo ? 'Nothing to undo' : 'Nothing to redo');
      return;
    }
    to.push(this.snap());
    const sizeChanged = s.width !== d.width || s.depth !== d.depth;
    const paintChanged = s.paint !== d.paint;
    d.width = s.width;
    d.depth = s.depth;
    d.paint = s.paint;
    d.puddles = s.puddles.map(copyPuddle);
    d.lamps = s.lamps;
    d.bumpiness = s.bumpiness;
    if (sizeChanged || paintChanged) {
      const g = makeGrid(s.width, s.depth);
      g.data = decodePaint(s.paint, g.w * g.h);
      this.layer.setGrid(g);
    }
    if (this.selPuddle >= d.puddles.length) this.selPuddle = -1;
    if (sizeChanged) {
      this.layout();
      this.fit();
    }
    this.scheduleSave();
    this.renderUndoButtons();
    this.renderSide();
    this.renderChips();
    this.renderHint();
    this.requestDraw();
  }

  private scheduleSave(): void {
    if (!this.def) return;
    this.saveState = 'pending';
    this.renderChips();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = 0;
      // never save half a stroke: the stroke's own commit reschedules
      if (this.drag && this.drag.kind !== 'pan') this.scheduleSave();
      else this.flushSave();
    }, SAVE_DELAY_MS);
  }

  private savePrefs(): void {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs));
    } catch {
      /* not essential */
    }
  }

  // ---- size / bumpiness slider drags --------------------------------------------------------------

  private beginSizeDrag(): void {
    if (this.sizeBase || !this.def) return;
    const g = this.layer.grid;
    this.sizeBase = { snap: this.snap(), grid: { ...g, data: g.data.slice() } };
  }

  /** Live resize from the state before the drag, so shrinking and growing back loses nothing. */
  private applySize(width: number, depth: number): void {
    const d = this.def;
    const base = this.sizeBase;
    if (!d || !base) return;
    const sz = clampSize(width, depth);
    if (sz.width === d.width && sz.depth === d.depth) {
      this.renderSize();
      return;
    }
    const g = makeGrid(sz.width, sz.depth);
    g.data = resizePaint(base.grid.data, base.grid.w, base.grid.h, g.w, g.h, PAINT.grass);
    this.layer.setGrid(g);
    d.width = sz.width;
    d.depth = sz.depth;
    d.puddles = base.snap.puddles.map((p) => clampPuddle(p, sz.width, sz.depth));
    // keep the zoom while the garden fits, so the change in size is visible
    this.layout();
    const v = this.view;
    if (sz.width * v.scale > v.w - 40 || sz.depth * v.scale > v.h - 150) this.fit();
    else this.clampView();
    this.renderSize();
    this.scheduleStats();
    this.renderPuddles();
    this.renderLamps();
    this.renderChips();
    this.requestDraw();
  }

  private commitSliderDrags(): void {
    const d = this.def;
    if (this.sizeBase) {
      const base = this.sizeBase.snap;
      this.sizeBase = null;
      if (d && (base.width !== d.width || base.depth !== d.depth)) this.commit(base, true);
      else this.renderSize();
    }
    if (this.bumpBase) {
      const base = this.bumpBase;
      this.bumpBase = null;
      if (d && base.bumpiness !== d.bumpiness) this.commit(base, false);
    }
  }

  // ---- gardens: rename / duplicate / delete / play ----------------------------------------------------

  private uniqueName(base: string, skipId?: string): string {
    const names = new Set(GardenStore.list().filter((g) => g.id !== skipId).map((g) => g.name));
    if (!names.has(base)) return base;
    for (let n = 2; ; n++) if (!names.has(`${base} ${n}`)) return `${base} ${n}`;
  }

  private renameFromInput(): void {
    if (!this.def) return;
    this.rename(this.def.id, this.nameInput.value);
  }

  private rename(id: string, name: string): void {
    const clean = name.trim().slice(0, 60);
    if (this.def && this.def.id === id) {
      if (!clean) {
        this.nameInput.value = this.def.name;
        return;
      }
      if (clean === this.def.name) return;
      this.def.name = clean;
      this.nameInput.value = clean;
      this.saveState = 'pending';
      this.flushSave();
    } else {
      const g = GardenStore.get(id);
      if (!g || !clean) return;
      GardenStore.save({ ...g, name: clean });
    }
    this.renderList();
  }

  private startRename(id: string): void {
    const row = this.listEl.querySelector<HTMLElement>(`[data-garden="${CSS.escape(id)}"]`);
    const nameEl = row?.querySelector<HTMLElement>('.gd-gname');
    if (!row || !nameEl) return;
    const current = id === this.def?.id ? this.def.name : (GardenStore.get(id)?.name ?? '');
    row.classList.add('renaming');
    nameEl.innerHTML = `<input maxlength="48" spellcheck="false" aria-label="Garden name" value="${esc(current)}"/>`;
    const inp = nameEl.querySelector('input')!;
    inp.focus();
    inp.select();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (ok) this.rename(id, inp.value);
      if (id === this.def?.id) this.nameInput.value = this.def.name;
      this.renderList();
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    inp.addEventListener('blur', () => finish(true));
  }

  private duplicate(id: string): void {
    if (id === this.def?.id) this.flushSave();
    const src = GardenStore.get(id);
    if (!src) return;
    const copy: GardenDef = { ...src, id: GardenStore.newId(), name: this.uniqueName(`${src.name} copy`), puddles: src.puddles.map(copyPuddle), updated: Date.now() };
    GardenStore.save(copy);
    this.selectGarden(copy.id);
    this.toast(`Duplicated as “${copy.name}”`);
  }

  private askDelete(id: string): void {
    const g = id === this.def?.id ? this.def : GardenStore.get(id);
    if (!g) return;
    const playing = GardenStore.activeId === id;
    this.confirm(
      `Delete “${esc(g.name)}”?`,
      `The garden and its paint are removed from this browser. This cannot be undone.${playing ? ' You are playing it right now: the game keeps it until the next reload, then the back garden returns.' : ''}`,
      'Delete',
      () => this.deleteGarden(id),
    );
  }

  private deleteGarden(id: string): void {
    const list = GardenStore.list();
    const idx = list.findIndex((g) => g.id === id);
    if (id === this.def?.id) {
      if (this.saveTimer) clearTimeout(this.saveTimer);
      this.saveTimer = 0;
      this.saveState = 'saved';
      this.def = null;
    }
    GardenStore.remove(id);
    this.histories.delete(id);
    this.thumbs.delete(id);
    if (this.selId === id) {
      const rest = GardenStore.list();
      const next = rest[Math.min(Math.max(0, idx), rest.length - 1)];
      this.selectGarden(next ? next.id : DEFAULT_GARDEN_ID);
    } else this.renderList();
    this.toast('Garden deleted');
  }

  private play(): void {
    if (this.drag) this.endDrag(true);
    this.commitSliderDrags();
    if (this.def && this.saveState !== 'saved') {
      this.saveState = 'pending';
      this.flushSave();
    }
    const id = this.def ? this.def.id : DEFAULT_GARDEN_ID;
    GardenStore.activeId = id;
    this.renderList();
    this.renderChips();
    if (this.onPlay) this.onPlay(id);
    else this.toast('Saved — reload the game to play this garden');
  }

  // ---- puddles ---------------------------------------------------------------------------------------

  private deletePuddle(i: number): void {
    const d = this.def;
    if (!d || i < 0 || i >= d.puddles.length) return;
    const before = this.snap();
    d.puddles.splice(i, 1);
    this.selPuddle = -1;
    this.hoverPuddle = -1;
    this.commit(before, false);
  }

  private hitPuddle(x: number, z: number): number {
    const d = this.def;
    if (!d) return -1;
    if (this.selPuddle >= 0 && d.puddles[this.selPuddle] && insidePuddle(d.puddles[this.selPuddle], x, z)) return this.selPuddle;
    for (let i = d.puddles.length - 1; i >= 0; i--) if (insidePuddle(d.puddles[i], x, z)) return i;
    return -1;
  }

  private hitHandle(sx: number, sy: number): PuddleHandle | null {
    const d = this.def;
    if (!d || this.selPuddle < 0 || !d.puddles[this.selPuddle]) return null;
    let best: PuddleHandle | null = null;
    let bd = 10 * 10;
    for (const h of puddleHandles(this.view, d.puddles[this.selPuddle])) {
      const dd = (h.x - sx) ** 2 + (h.y - sy) ** 2;
      if (dd < bd) {
        bd = dd;
        best = h.h;
      }
    }
    return best;
  }

  /** The puddle a "new puddle" drag would make. */
  private draftPuddle(d: Extract<Drag, { kind: 'pnew' }>): PuddleDef {
    const w = Math.abs(d.bx - d.ax);
    const h = Math.abs(d.bz - d.az);
    const p: PuddleDef =
      w < 0.3 && h < 0.3
        ? { x: d.ax, z: d.az, rx: 1.0, rz: 0.7, rot: 0 }
        : { x: (d.ax + d.bx) / 2, z: (d.az + d.bz) / 2, rx: w / 2, rz: h / 2, rot: 0 };
    return clampPuddle(p, this.def!.width, this.def!.depth);
  }

  private nudgePuddle(dx: number, dz: number): void {
    const d = this.def;
    if (!d || this.selPuddle < 0) return;
    const before = this.snap();
    const p = d.puddles[this.selPuddle];
    d.puddles[this.selPuddle] = clampPuddle({ ...p, x: p.x + dx, z: p.z + dz }, d.width, d.depth);
    this.commit(before, false);
  }

  // ---- view --------------------------------------------------------------------------------------------

  private layout(): void {
    if (!this.root) return;
    const rc = this.mapEl.getBoundingClientRect();
    const w = Math.max(50, Math.round(rc.width));
    const h = Math.max(50, Math.round(rc.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rel = this.view.scale / this.fitScale;
    const first = this.canvas.width === 300 && this.canvas.height === 150;
    this.dpr = dpr;
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    this.view.w = w;
    this.view.h = h;
    const W = this.def?.width ?? 28;
    const D = this.def?.depth ?? 20;
    // room for the tool bars + top ruler above, the legend / hint below, the left ruler and the zoom bar at the sides
    const bars = this.barsEl.offsetParent ? this.barsEl.offsetTop + this.barsEl.offsetHeight : 104;
    const top = bars + 28;
    const bottom = 66;
    this.fitTop = top;
    this.fitBottom = bottom;
    this.fitScale = Math.max(1, Math.min((w - 120) / (W + 0.6), (h - top - bottom) / (D + 0.6)));
    if (first || !Number.isFinite(rel)) this.fit();
    else this.view.scale = this.fitScale * rel;
    this.cacheKey.length = 0;
  }

  private fit(): void {
    this.view.scale = this.fitScale;
    // centre the garden in the free band between the bars on top and the legend / hint below
    this.view.cx = 0;
    this.view.cz = -((this.fitTop - this.fitBottom) / 2) / this.fitScale;
    this.requestDraw();
  }

  private zoomBy(f: number, sx: number, sy: number): void {
    const v = this.view;
    const wx = toWX(v, sx);
    const wz = toWZ(v, sy);
    v.scale = Math.min(Math.max(this.fitScale * 14, 260), Math.max(this.fitScale * 0.6, v.scale * f));
    v.cx = wx - (sx - v.w / 2) / v.scale;
    v.cz = wz - (sy - v.h / 2) / v.scale;
    this.clampView();
    this.requestDraw();
  }

  private clampView(): void {
    const v = this.view;
    const W = (this.def?.width ?? 28) / 2;
    const D = (this.def?.depth ?? 20) / 2;
    v.cx = Math.min(W, Math.max(-W, v.cx));
    v.cz = Math.min(D, Math.max(-D, v.cz));
  }

  // ---- pointer -----------------------------------------------------------------------------------------

  private toLocal(e: PointerEvent | WheelEvent): { sx: number; sy: number } {
    const rc = this.canvas.getBoundingClientRect();
    return { sx: e.clientX - rc.left, sy: e.clientY - rc.top };
  }

  private setCursor(sx: number, sy: number): void {
    this.cursor.sx = sx;
    this.cursor.sy = sy;
    this.cursor.x = toWX(this.view, sx);
    this.cursor.z = toWZ(this.view, sy);
    this.cursor.inside = true;
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (!this.def || this.drag) return;
    const { sx, sy } = this.toLocal(e);
    this.setCursor(sx, sy);
    const x = this.cursor.x;
    const z = this.cursor.z;
    const id = e.pointerId;
    if (e.button === 1 || e.button === 2 || (e.button === 0 && this.spaceDown)) {
      this.drag = { kind: 'pan', id, sx, sy, cx: this.view.cx, cz: this.view.cz };
    } else if (e.button === 0) {
      if (this.tool === 'brush') {
        const before = this.snap();
        let changed: boolean;
        if (e.shiftKey && this.lastPaint) changed = this.layer.stroke(this.lastPaint.x, this.lastPaint.z, x, z, this.brush, this.surface);
        else changed = this.layer.stroke(x, z, x, z, this.brush, this.surface);
        this.drag = { kind: 'paint', id, x, z, before, changed };
        if (changed) this.scheduleStats();
      } else if (this.tool === 'line') {
        this.drag = { kind: 'line', id, ax: x, az: z, bx: x, bz: z };
      } else {
        const d = this.def;
        const handle = this.hitHandle(sx, sy);
        const hit = handle ? this.selPuddle : this.hitPuddle(x, z);
        if (handle) {
          this.drag = { kind: 'phandle', id, index: this.selPuddle, handle, before: this.snap(), moved: false };
        } else if (hit >= 0) {
          this.selPuddle = hit;
          const p = d.puddles[hit];
          this.drag = { kind: 'pmove', id, index: hit, ox: p.x - x, oz: p.z - z, before: this.snap(), moved: false };
          this.renderPuddles();
        } else if (d.puddles.length >= MAX_PUDDLES) {
          this.selPuddle = -1;
          this.renderPuddles();
          this.toast(`A garden can have at most ${MAX_PUDDLES} puddles`, true);
        } else {
          this.selPuddle = -1;
          this.drag = { kind: 'pnew', id, ax: x, az: z, bx: x, bz: z, before: this.snap() };
          this.renderPuddles();
        }
      }
    } else return;
    e.preventDefault();
    try {
      this.canvas.setPointerCapture(id);
    } catch {
      /* synthetic pointer */
    }
    this.renderHint();
    this.updateCursorStyle();
    this.requestDraw();
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (!this.def) return;
    const d = this.drag;
    if (d && d.id !== e.pointerId) return;
    const { sx, sy } = this.toLocal(e);
    if (d?.kind === 'paint') {
      // every coalesced sample, each joined to the previous one by a capsule: no gaps at any speed
      const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      const list = evs.length ? evs : [e];
      const rc = this.canvas.getBoundingClientRect();
      for (const ev of list) {
        const x = toWX(this.view, ev.clientX - rc.left);
        const z = toWZ(this.view, ev.clientY - rc.top);
        if (this.layer.stroke(d.x, d.z, x, z, this.brush, this.surface)) d.changed = true;
        d.x = x;
        d.z = z;
      }
      if (d.changed) this.scheduleStats();
    }
    this.setCursor(sx, sy);
    const x = this.cursor.x;
    const z = this.cursor.z;
    if (!d) {
      if (this.tool === 'puddle' && !this.spaceDown) {
        const hh = this.hitHandle(sx, sy);
        const hp = hh ? this.selPuddle : this.hitPuddle(x, z);
        if (hh !== this.hoverHandle || hp !== this.hoverPuddle) {
          this.hoverHandle = hh;
          this.hoverPuddle = hp;
          this.updateCursorStyle();
        }
      }
      this.requestDraw();
      return;
    }
    const def = this.def;
    switch (d.kind) {
      case 'pan':
        this.view.cx = d.cx - (sx - d.sx) / this.view.scale;
        this.view.cz = d.cz - (sy - d.sy) / this.view.scale;
        this.clampView();
        break;
      case 'line': {
        let bx = x;
        let bz = z;
        if (e.shiftKey) {
          const len = Math.hypot(x - d.ax, z - d.az);
          const step = Math.PI / 12;
          const a = Math.round(Math.atan2(z - d.az, x - d.ax) / step) * step;
          bx = d.ax + Math.cos(a) * len;
          bz = d.az + Math.sin(a) * len;
        }
        d.bx = bx;
        d.bz = bz;
        break;
      }
      case 'pnew':
        d.bx = x;
        d.bz = z;
        break;
      case 'pmove': {
        const p = def.puddles[d.index];
        if (!p) break;
        def.puddles[d.index] = clampPuddle({ ...p, x: x + d.ox, z: z + d.oz }, def.width, def.depth);
        d.moved = true;
        break;
      }
      case 'phandle': {
        const p = def.puddles[d.index];
        if (!p) break;
        const dx = x - p.x;
        const dz = z - p.z;
        const cs = Math.cos(p.rot);
        const sn = Math.sin(p.rot);
        const n = { ...p };
        if (d.handle === 'rot') {
          let a = Math.atan2(dx, -dz);
          if (e.shiftKey) a = Math.round(a / (Math.PI / 12)) * (Math.PI / 12);
          n.rot = a;
        } else if (d.handle === 'x+' || d.handle === 'x-') n.rx = Math.min(PUDDLE_MAX_R, Math.max(PUDDLE_MIN_R, Math.abs(dx * cs + dz * sn)));
        else n.rz = Math.min(PUDDLE_MAX_R, Math.max(PUDDLE_MIN_R, Math.abs(-dx * sn + dz * cs)));
        def.puddles[d.index] = clampPuddle(n, def.width, def.depth);
        d.moved = true;
        break;
      }
      default:
        break;
    }
    if (d.kind === 'pmove' || d.kind === 'phandle') this.renderOpts();
    this.requestDraw();
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    if (!this.drag || this.drag.id !== e.pointerId) return;
    // the release point counts as a last move (pens / synthetic events may release away from the last move)
    this.onPointerMove(e);
    this.endDrag(true);
  };

  private readonly onPointerCancel = (e: PointerEvent): void => {
    if (!this.drag || this.drag.id !== e.pointerId) return;
    this.endDrag(true);
  };

  /** Finish the current drag; `apply` = keep its result (false only for an Esc-cancelled line / puddle draft). */
  private endDrag(apply: boolean): void {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    try {
      if (this.canvas.hasPointerCapture(d.id)) this.canvas.releasePointerCapture(d.id);
    } catch {
      /* ignore */
    }
    const def = this.def;
    if (def) {
      switch (d.kind) {
        case 'paint':
          this.lastPaint = { x: d.x, z: d.z };
          if (d.changed) this.commit(d.before, true);
          break;
        case 'line':
          if (apply) {
            const before = this.snap();
            if (this.layer.stroke(d.ax, d.az, d.bx, d.bz, this.brush, this.surface)) this.commit(before, true);
            this.lastPaint = { x: d.bx, z: d.bz };
          }
          break;
        case 'pnew':
          if (apply && def.puddles.length < MAX_PUDDLES) {
            def.puddles.push(this.draftPuddle(d));
            this.selPuddle = def.puddles.length - 1;
            this.commit(d.before, false);
          }
          break;
        case 'pmove':
        case 'phandle':
          if (d.moved) this.commit(d.before, false);
          this.renderPuddles();
          break;
        default:
          break;
      }
    }
    this.renderHint();
    this.updateCursorStyle();
    this.requestDraw();
  }

  private readonly onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    if (!this.def) return;
    const { sx, sy } = this.toLocal(e);
    const k = e.ctrlKey ? 0.012 : 0.0022;
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    this.zoomBy(Math.exp(-dy * k), sx, sy);
    this.setCursor(sx, sy);
  };

  private updateCursorStyle(): void {
    const c = this.canvas;
    if (!c) return;
    let cur = 'default';
    const d = this.drag;
    if (d?.kind === 'pan') cur = 'grabbing';
    else if (this.spaceDown) cur = 'grab';
    else if (this.tool === 'brush') cur = 'none';
    else if (this.tool === 'line') cur = 'crosshair';
    else {
      const h = d?.kind === 'phandle' ? d.handle : this.hoverHandle;
      if (h === 'rot') cur = 'alias';
      else if (h) cur = 'pointer';
      else if (d?.kind === 'pmove' || this.hoverPuddle >= 0) cur = 'move';
      else cur = 'crosshair';
    }
    if (c.style.cursor !== cur) c.style.cursor = cur;
  }

  // ---- keyboard ------------------------------------------------------------------------------------------

  /**
   * Window capture-phase keydown: runs before the game's Input, so while the designer is open no key reaches the
   * game. Keys typed into the designer's own text fields are let through to the field and stopped at the designer
   * root instead (onRootKeyDown), so the field's own handlers still run.
   */
  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (!this.isOpen || e === this.openEvent) return;
    const tgt = e.target as HTMLElement | null;
    const typing = !!tgt && !!this.root?.contains(tgt) && (tgt.tagName === 'TEXTAREA' || (tgt.tagName === 'INPUT' && (tgt as HTMLInputElement).type !== 'range'));
    if (typing) return;
    e.stopImmediatePropagation();
    if (this.modalKind !== 'none') {
      if (e.key === 'Escape') this.closeModal();
      else if (e.key === 'Enter') this.modalOk();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const custom = !!this.def;
    if (e.code === 'Space') {
      e.preventDefault();
      if (!this.spaceDown) {
        this.spaceDown = true;
        this.updateCursorStyle();
        this.renderHint();
      }
      return;
    }
    if (this.toggleKey && e.code === this.toggleKey && !mod) {
      e.preventDefault();
      this.close();
      return;
    }
    let handled = true;
    const sk = SURFACE_KEYS[e.code];
    if (sk !== undefined && !mod && custom) this.setSurface(sk);
    else {
      switch (e.code) {
        case 'Escape':
          if (this.drag && this.drag.kind !== 'paint') this.endDrag(false);
          else if (this.selPuddle >= 0) {
            this.selPuddle = -1;
            this.renderPuddles();
            this.renderHint();
            this.requestDraw();
          } else this.close();
          break;
        case 'KeyZ':
          if (mod && custom) {
            if (e.shiftKey) this.redo();
            else this.undo();
          } else handled = false;
          break;
        case 'KeyY':
          if (mod && custom) this.redo();
          else handled = false;
          break;
        case 'KeyB':
          if (!mod && custom) this.setTool('brush');
          else handled = false;
          break;
        case 'KeyL':
          if (!mod && custom) this.setTool('line');
          else handled = false;
          break;
        case 'KeyP':
          if (!mod && custom) this.setTool('puddle');
          else handled = false;
          break;
        case 'KeyF':
          if (!mod && custom) this.fillGarden();
          else handled = false;
          break;
        case 'KeyG':
          if (!mod && custom) this.toggleGrid();
          else handled = false;
          break;
        case 'KeyN':
          if (!mod) this.openNew();
          else handled = false;
          break;
        case 'BracketLeft':
          if (custom) this.setBrush(this.brush / 1.25);
          break;
        case 'BracketRight':
          if (custom) this.setBrush(this.brush * 1.25);
          break;
        case 'Delete':
        case 'Backspace':
          if (this.selPuddle >= 0) this.deletePuddle(this.selPuddle);
          break;
        case 'ArrowLeft':
        case 'ArrowRight':
        case 'ArrowUp':
        case 'ArrowDown':
          if (this.selPuddle >= 0 && !mod) {
            const s = e.shiftKey ? 1 : 0.1;
            this.nudgePuddle(e.code === 'ArrowLeft' ? -s : e.code === 'ArrowRight' ? s : 0, e.code === 'ArrowUp' ? -s : e.code === 'ArrowDown' ? s : 0);
          } else handled = false;
          break;
        case 'Digit0':
        case 'Numpad0':
          if (custom) this.fit();
          break;
        case 'Equal':
        case 'NumpadAdd':
          if (custom) this.zoomBy(1.4, this.view.w / 2, this.view.h / 2);
          break;
        case 'Minus':
        case 'NumpadSubtract':
          if (custom) this.zoomBy(1 / 1.4, this.view.w / 2, this.view.h / 2);
          break;
        default:
          handled = false;
      }
    }
    if (handled) e.preventDefault();
  };

  /** Key-ups always reach the game (a driving key released while the designer is open must not stay held). */
  private readonly onKeyUp = (e: KeyboardEvent): void => {
    if (e.code === 'Space' && this.spaceDown) {
      this.spaceDown = false;
      if (this.isOpen) {
        this.updateCursorStyle();
        this.renderHint();
      }
    }
  };

  /** Keydowns typed into the designer's fields stop here (bubble phase) so they never reach the game. */
  private readonly onRootKeyDown = (e: KeyboardEvent): void => {
    e.stopPropagation();
    const tgt = e.target as HTMLElement | null;
    if (e.key !== 'Escape' || !tgt) return;
    if (this.modalKind !== 'none') this.closeModal();
    else if (tgt !== this.root) tgt.blur();
  };

  // ---- modals ------------------------------------------------------------------------------------------

  private openModal(kind: 'confirm' | 'new', html: string, wide = false): void {
    this.modalKind = kind;
    this.modalEl.className = `gd-modal${wide ? ' wide' : ''}`;
    this.modalEl.innerHTML = html;
    this.modalBg.classList.add('show');
  }

  private closeModal(): void {
    if (this.modalKind === 'none') return;
    this.modalKind = 'none';
    this.confirmAction = null;
    if (this.newThumbTimer) clearTimeout(this.newThumbTimer);
    this.newThumbTimer = 0;
    this.modalBg.classList.remove('show');
    this.modalEl.innerHTML = '';
  }

  private confirm(title: string, text: string, ok: string, fn: () => void): void {
    this.confirmAction = fn;
    this.openModal('confirm', `<h3>${title}</h3><p>${text}</p>
      <div class="gd-row"><button class="gd-btn" data-act="modal-close">Cancel</button>
      <button class="gd-btn primary" data-act="modal-ok">${ok}</button></div>`);
  }

  private openNew(): void {
    if (!this.root) return;
    if (this.drag) this.endDrag(true);
    const base = this.def ?? { width: 28, depth: 20 };
    this.newW = base.width;
    this.newD = base.depth;
    if (!TEMPLATE_BY_ID.has(this.newTpl)) this.newTpl = 'oval';
    const name = this.uniqueName('My garden');
    this.openModal(
      'new',
      `<h3>New garden</h3>
      <p>Start from a layout — everything can be repainted afterwards. Custom gardens have a fence and no obstacles.</p>
      <div class="gd-tpls">${TEMPLATES.map((t) => `<button class="gd-tpl${t.id === this.newTpl ? ' on' : ''}" data-tpl="${t.id}"><div class="gd-tpl-pic"><canvas></canvas></div><b>${esc(t.name)}</b><small>${esc(t.blurb)}</small></button>`).join('')}</div>
      <div class="gd-lbl">Size</div>
      <div class="gd-sizes">
        <div class="gd-num"><input type="number" data-new="w" min="${GARDEN_LIMITS.minWidth}" max="${GARDEN_LIMITS.maxWidth}" step="0.5" value="${this.newW}" aria-label="Width in metres"/><span>m</span></div>
        <span class="gd-x">×</span>
        <div class="gd-num"><input type="number" data-new="d" min="${GARDEN_LIMITS.minDepth}" max="${GARDEN_LIMITS.maxDepth}" step="0.5" value="${this.newD}" aria-label="Depth in metres"/><span>m</span></div>
        ${SIZE_PRESETS.map(([w, d, n]) => `<button class="gd-pill" data-newsize="${w}x${d}" title="${n}">${w}×${d}</button>`).join('')}
        <span class="gd-area-note" data-o="newarea"></span>
      </div>
      <div class="gd-lbl">Name</div>
      <input class="gd-text" data-new="name" maxlength="48" spellcheck="false" value="${esc(name)}"/>
      <div class="gd-row"><button class="gd-btn" data-act="modal-close">Cancel</button>
      <button class="gd-btn primary" data-act="modal-ok">${ICONS.newg}<span>Create garden</span></button></div>`,
      true,
    );
    const m = this.modalEl;
    const wIn = m.querySelector<HTMLInputElement>('[data-new="w"]')!;
    const dIn = m.querySelector<HTMLInputElement>('[data-new="d"]')!;
    const onSize = () => {
      const sz = clampSize(Number(wIn.value), Number(dIn.value));
      this.newW = sz.width;
      this.newD = sz.depth;
      this.renderNewMeta();
      if (this.newThumbTimer) clearTimeout(this.newThumbTimer);
      this.newThumbTimer = window.setTimeout(() => this.renderNewThumbs(), 120);
    };
    wIn.addEventListener('input', onSize);
    dIn.addEventListener('input', onSize);
    const norm = () => {
      wIn.value = String(this.newW);
      dIn.value = String(this.newD);
    };
    wIn.addEventListener('change', norm);
    dIn.addEventListener('change', norm);
    m.querySelectorAll<HTMLElement>('[data-newsize]').forEach((b) =>
      b.addEventListener('click', () => {
        const [w, d] = b.dataset.newsize!.split('x').map(Number);
        wIn.value = String(w);
        dIn.value = String(d);
        onSize();
      }),
    );
    m.querySelectorAll<HTMLElement>('.gd-tpl').forEach((b) => b.addEventListener('dblclick', () => this.modalOk()));
    // Enter in any of the fields creates the garden
    m.querySelectorAll<HTMLInputElement>('input').forEach((el) =>
      el.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        onSize();
        this.modalOk();
      }),
    );
    this.renderNewMeta();
    this.renderNewThumbs();
  }

  private renderNewMeta(): void {
    const a = this.newW * this.newD;
    const el = this.modalEl.querySelector<HTMLElement>('[data-o="newarea"]');
    if (el) el.innerHTML = `${fmtArea(a)}${a > BIG_AREA ? ' · <span style="color:var(--gd-warn)">large: slower to load</span>' : ''}`;
    this.modalEl.querySelectorAll<HTMLElement>('[data-newsize]').forEach((b) => b.classList.toggle('on', b.dataset.newsize === `${this.newW}x${this.newD}`));
  }

  private renderNewThumbs(): void {
    this.newThumbTimer = 0;
    const W = this.newW;
    const D = this.newD;
    this.modalEl.querySelectorAll<HTMLElement>('.gd-tpl').forEach((b) => {
      const t = TEMPLATE_BY_ID.get(b.dataset.tpl!);
      const cv = b.querySelector('canvas');
      if (!t || !cv) return;
      const res = t.build(W, D);
      const g = makeGrid(W, D, res.data);
      const box = b.querySelector<HTMLElement>('.gd-tpl-pic')!.getBoundingClientRect();
      const bw = Math.max(80, Math.floor(box.width - 8));
      const bh = Math.max(60, Math.floor(box.height - 8));
      const s = Math.min(bw / W, bh / D);
      const tw = Math.round(W * s);
      const th = Math.round(D * s);
      renderThumb(g, res.puddles, tw * 2, th * 2, cv);
      cv.style.width = `${tw}px`;
      cv.style.height = `${th}px`;
    });
  }

  private modalOk(): void {
    if (this.modalKind === 'confirm') {
      const fn = this.confirmAction;
      this.closeModal();
      fn?.();
    } else if (this.modalKind === 'new') {
      const name = this.modalEl.querySelector<HTMLInputElement>('[data-new="name"]')?.value ?? '';
      const tpl = this.newTpl;
      const w = this.newW;
      const d = this.newD;
      this.closeModal();
      this.createGarden(tpl, w, d, name);
      this.toast(`Created “${this.def?.name ?? 'garden'}” — start painting`);
    }
  }

  private toast(msg: string, bad = false): void {
    if (!this.toastEl) return;
    this.toastEl.textContent = msg;
    this.toastEl.classList.toggle('bad', bad);
    this.toastEl.classList.add('show');
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastTimer = 0;
      this.toastEl.classList.remove('show');
    }, 2300);
  }

  // ---- drawing -----------------------------------------------------------------------------------------

  private requestDraw(): void {
    if (this.raf || !this.isOpen) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  private draw(): void {
    if (!this.root || !this.isOpen) return;
    const ctx = this.ctx;
    const def = this.def;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!def) return;
    this.layer.flush();
    const v = this.view;
    const dpr = this.dpr;
    // cached board: shadow, surfaces, relief, grid, fence
    const key = [v.scale, v.cx, v.cz, v.w, v.h, dpr, this.layer.version, def.bumpiness, def.width, def.depth, this.showGrid];
    const k = this.cacheKey;
    let same = k.length === key.length;
    for (let i = 0; same && i < key.length; i++) same = k[i] === key[i];
    if (!same || !this.boardCache) {
      k.length = 0;
      k.push(...key);
      if (!this.boardCache) this.boardCache = document.createElement('canvas');
      const bc = this.boardCache;
      if (bc.width !== this.canvas.width || bc.height !== this.canvas.height) {
        bc.width = this.canvas.width;
        bc.height = this.canvas.height;
      }
      const sc = bc.getContext('2d')!;
      sc.setTransform(1, 0, 0, 1, 0, 0);
      sc.clearRect(0, 0, bc.width, bc.height);
      sc.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawBoardShadow(sc, v, def.width, def.depth);
      this.layer.draw(sc, v, dpr, def.bumpiness);
      drawGrid(sc, v, def.width, def.depth, this.showGrid);
      drawFence(sc, v, def.width, def.depth);
    }
    ctx.drawImage(this.boardCache, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // puddles, lamps
    for (const p of def.puddles) drawPuddle(ctx, v, p);
    if (def.lamps === 'fence') drawLamps(ctx, v, fenceLampSpots(def.width, def.depth));

    const d = this.drag;
    if (this.tool === 'puddle') {
      if (this.hoverPuddle >= 0 && this.hoverPuddle !== this.selPuddle && !d && def.puddles[this.hoverPuddle]) {
        drawPuddleSelection(ctx, v, def.puddles[this.hoverPuddle], false, null);
      }
      if (this.selPuddle >= 0 && def.puddles[this.selPuddle]) {
        const hot = d?.kind === 'phandle' ? d.handle : this.hoverHandle;
        drawPuddleSelection(ctx, v, def.puddles[this.selPuddle], true, hot);
        if (d && (d.kind === 'pmove' || d.kind === 'phandle')) {
          const p = def.puddles[this.selPuddle];
          badge(ctx, toSX(v, p.x), toSY(v, p.z) - Math.max(p.rx, p.rz) * v.scale - 40, `${(p.rx * 2).toFixed(1)} × ${(p.rz * 2).toFixed(1)} m`);
        }
      }
      if (d?.kind === 'pnew') drawPuddleDraft(ctx, v, this.draftPuddle(d), def.puddles.length < MAX_PUDDLES);
    }
    const color = SURFACE_CSS[this.surface];
    if (d?.kind === 'line') drawStripPreview(ctx, v, d.ax, d.az, d.bx, d.bz, this.brush, color);
    else if ((this.tool === 'brush' || this.tool === 'line') && this.cursor.inside && !this.spaceDown && d?.kind !== 'pan') {
      drawBrushCursor(ctx, v, this.cursor.x, this.cursor.z, this.brush, color);
    }
    // keep the hint pill clear of the scale legend in the bottom-left corner
    const lw = Math.round(drawLegend(ctx, v));
    if (lw !== this.legendW) {
      this.legendW = lw;
      this.hintWrap.style.left = `${lw + 24}px`;
    }
    this.zoomEl.textContent = `${(v.scale / this.fitScale).toFixed(1)}×`;
  }
}
