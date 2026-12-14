// Garden designer: a full-screen overlay to create custom gardens — pick a size, paint lawn / dirt / gravel (each
// with its softness: how easily it ruts), paint ground height (mounds, jumps, ridges, hollows), place puddles and
// traffic cones and scenery, choose lamps and bumpiness — stored through GardenStore (src/world/gardenDef.ts).
//
// Independence: this module (and everything under src/designer/) imports only world definitions and helpers plus DOM /
// canvas code — never three.js or src/world/layout.ts — because the game's layout is built from the garden chosen
// at page load.
//
// Keys while open (window capture phase, so the game underneath never sees them): 1 / 2 / 3 lawn / dirt / gravel ·
// 4 ground height · B brush · L line · P puddles · C cones · O objects · F fill the garden (height: flatten it) · [ ] brush size ·
// G grid · 0 fit · + / - zoom · Ctrl/Cmd+Z undo · Shift+Ctrl/Cmd+Z or Ctrl+Y redo · Del delete the selected puddle /
// cone · arrows nudge it · N new garden · Esc cancel / deselect / close. Mouse: drag to paint (Shift-click = straight
// line from the last stroke; height: Alt inverts raise / lower), cones: click to place, drag for a row, drag a cone to
// move it; Space-drag / right-drag / middle-drag pan, wheel zoom.
// Both Play and Design track save before changing the active garden.
import { editableBackGarden } from '../world/backGarden';
import { clampScenery, SCENERY, sceneryLimit, type SceneryDef, type SceneryKind } from '../world/scenery';
import { drawScenery, pickObject } from './sceneryDraw';
import { CIRCUITS, circuitById, circuitGarden, circuitTracks } from '../world/circuits';
import { downloadJSON } from '../core/download';
import {
  clampCone, clampSize, decodeHeights, decodePaint, decodeSoft, BACK_GARDEN_ID, DEFAULT_GARDEN_ID, encodeHeights, encodePaint,
  encodeSoft, gardenFile, GARDEN_LIMITS, GardenStore, PAINT, resizeGrid, resizePaint, SOFT_MAX, SOFT_NORMAL, type ConeDef,
  type GardenDef, type PaintKind, type PuddleDef,
} from '../world/gardenDef';
import { softnessBlurb, softnessWord } from '../world/softness';
import { BACK_GARDEN_INFO, backGardenSvg, circuitPreview } from './builtinPreview';
import {
  badge, conePickRadius, drawBoardShadow, drawBrushCursor, drawConeDraft, drawCones, drawFence, drawGrid,
  drawHeightCursor, drawLamps, drawLegend, drawPuddle, drawPuddleDraft, drawPuddleSelection, drawStripPreview,
  puddleHandles, toSX, toSY, toWX, toWZ, type PuddleHandle,
} from './designerDraw';
import { DESIGNER_CSS, ICONS } from './designerStyles';
import {
  BRUSH_MAX, BRUSH_MIN, clampPuddle, CONE_GAP_MAX, CONE_GAP_MIN, coneRow, fenceLampSpots, HAMOUNT_MAX, HBRUSH_MAX,
  HBRUSH_MIN, heightAtCell, insidePuddle, makeGrid, MAX_CONES, MAX_PUDDLES, puddleArea, PUDDLE_MAX_R, PUDDLE_MIN_R,
  type Grid, type HeightStroke,
} from './paintOps';
import { PaintLayer, type BoardView } from './PaintLayer';
import { renderThumb, SURFACE_CSS, SURFACE_NAMES } from './surfaces';
import { TEMPLATE_BY_ID, TEMPLATES } from './templates';

type Tool = 'brush' | 'line' | 'puddle' | 'cone' | 'scenery';
/** what the brush / line tools paint: a surface (0 lawn, 1 dirt, 2 gravel) or the ground height */
const HEIGHT = 3;
type Channel = PaintKind | typeof HEIGHT;
type HeightMode = 'raise' | 'flatten';

/** Everything undo / redo restores. */
interface Snap {
  width: number;
  depth: number;
  paint: string;
  soft: string;
  heights: string;
  puddles: PuddleDef[];
  cones: ConeDef[];
  scenery: SceneryDef[];
  lamps: 'none' | 'fence';
  bumpiness: number;
}

type Drag =
  | { kind: 'pan'; id: number; sx: number; sy: number; cx: number; cz: number }
  | { kind: 'paint'; id: number; x: number; z: number; before: Snap; changed: boolean; hs: HeightStroke | null; amount: number }
  | { kind: 'line'; id: number; ax: number; az: number; bx: number; bz: number; amount: number }
  | { kind: 'pnew'; id: number; ax: number; az: number; bx: number; bz: number; before: Snap }
  | { kind: 'pmove'; id: number; index: number; ox: number; oz: number; before: Snap; moved: boolean }
  | { kind: 'phandle'; id: number; index: number; handle: PuddleHandle; before: Snap; moved: boolean }
  | { kind: 'cnew'; id: number; ax: number; az: number; bx: number; bz: number; sx: number; sy: number; row: boolean }
  | { kind: 'object'; id: number; index: number; ox: number; oz: number; before: Snap; moved: boolean }
  | { kind: 'cmove'; id: number; index: number; ox: number; oz: number; before: Snap; moved: boolean };

interface Prefs {
  surface: Channel;
  tool: Tool;
  brush: number;
  grid: boolean;
  lastId: string | null;
  /** softness per surface (lawn, dirt, gravel), 0..SOFT_MAX */
  soft: number[];
  /** height brush: change per stroke (mm, + raises), mode and radius (m) */
  hAmount: number;
  hMode: HeightMode;
  hBrush: number;
  /** distance between the cones of a row (m) */
  coneGap: number;
}

const PREFS_KEY = 'gardenracer.designer.ui.v1';
const MAX_UNDO = 80;
const SAVE_DELAY_MS = 500;
const DEFAULT_AREA = BACK_GARDEN_INFO.width * BACK_GARDEN_INFO.depth;
const BIG_AREA = 1000;
const SIZE_PRESETS: Array<[number, number, string]> = [[16, 12, 'Small'], [28, 20, 'Back garden'], [40, 30, 'Big'], [50, 40, 'Huge']];
const SURFACE_KEYS: Record<string, Channel> = {
  Digit1: PAINT.grass, Digit2: PAINT.dirt, Digit3: PAINT.gravel, Digit4: HEIGHT,
  Numpad1: PAINT.grass, Numpad2: PAINT.dirt, Numpad3: PAINT.gravel, Numpad4: HEIGHT,
};
/** height brush presets: name, radius (m), change (mm) */
const HEIGHT_PRESETS: Array<[string, string, number, number]> = [
  ['jump', 'Jump', 1.1, 280],
  ['bump', 'Bump', 0.35, 80],
  ['hollow', 'Hollow', 1.0, -150],
];
const SURFACE_CLASS = ['lawn', 'dirt', 'gravel'];
/** modifier key name for labels (Cmd on Apple keyboards; both Ctrl and Cmd work everywhere) */
const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
const fmtM = (n: number) => (Number.isInteger(n) ? `${n}` : n.toFixed(1));
const fmtArea = (a: number) => `${Math.round(a).toLocaleString('en-US')} m²`;
const brushLabel = (r: number) => `${r < 1 ? r.toFixed(2) : r.toFixed(1)} m`;
/** signed height in cm: "+28 cm", "−15 cm" */
const cmLabel = (mm: number) => `${mm > 0 ? '+' : mm < 0 ? '−' : ''}${Math.abs(mm / 10).toFixed(Math.abs(mm) % 10 ? 1 : 0)} cm`;
const copyCone = (c: ConeDef): ConeDef => ({ x: c.x, z: c.z });
/** brush slider position 0..1000 <-> radius (logarithmic: fine control of small brushes) */
const brushToSlider = (r: number) => Math.round((Math.log(r / BRUSH_MIN) / Math.log(BRUSH_MAX / BRUSH_MIN)) * 1000);
const sliderToBrush = (s: number) => roundBrush(BRUSH_MIN * Math.pow(BRUSH_MAX / BRUSH_MIN, s / 1000));
const hBrushToSlider = (r: number) => Math.round((Math.log(r / HBRUSH_MIN) / Math.log(HBRUSH_MAX / HBRUSH_MIN)) * 1000);
const sliderToHBrush = (s: number) => roundHBrush(HBRUSH_MIN * Math.pow(HBRUSH_MAX / HBRUSH_MIN, s / 1000));
function roundBrush(r: number): number {
  const q = r < 1 ? 0.05 : 0.1;
  return Number(Math.min(BRUSH_MAX, Math.max(BRUSH_MIN, Math.round(r / q) * q)).toFixed(2));
}
const copyPuddle = (p: PuddleDef): PuddleDef => ({ x: p.x, z: p.z, rx: p.rx, rz: p.rz, rot: p.rot });

function roundHBrush(r: number): number {
  return Number(Math.min(HBRUSH_MAX, Math.max(HBRUSH_MIN, Math.round(r / 0.05) * 0.05)).toFixed(2));
}

function loadPrefs(): Prefs {
  const d: Prefs = {
    surface: PAINT.dirt, tool: 'brush', brush: 0.6, grid: true, lastId: null, soft: [SOFT_NORMAL, SOFT_NORMAL, SOFT_NORMAL],
    hAmount: 280, hMode: 'raise', hBrush: 1.1, coneGap: 1.5,
  };
  try {
    const o = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null') as Partial<Prefs> | null;
    if (!o || typeof o !== 'object') return d;
    if (o.surface === 0 || o.surface === 1 || o.surface === 2 || o.surface === HEIGHT) d.surface = o.surface;
    if (o.tool === 'brush' || o.tool === 'line' || o.tool === 'puddle' || o.tool === 'cone' || o.tool === 'scenery') d.tool = o.tool;
    if (Number.isFinite(o.brush)) d.brush = roundBrush(o.brush as number);
    if (typeof o.grid === 'boolean') d.grid = o.grid;
    if (typeof o.lastId === 'string') d.lastId = o.lastId;
    if (Array.isArray(o.soft) && o.soft.length === 3 && o.soft.every((v) => Number.isInteger(v) && v >= 0 && v <= SOFT_MAX)) d.soft = o.soft.slice();
    if (Number.isFinite(o.hAmount)) d.hAmount = Math.max(-HAMOUNT_MAX, Math.min(HAMOUNT_MAX, Math.round((o.hAmount as number) / 10) * 10));
    if (o.hMode === 'raise' || o.hMode === 'flatten') d.hMode = o.hMode;
    if (Number.isFinite(o.hBrush)) d.hBrush = roundHBrush(o.hBrush as number);
    if (Number.isFinite(o.coneGap)) d.coneGap = Math.max(CONE_GAP_MIN, Math.min(CONE_GAP_MAX, o.coneGap as number));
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
  /** the player wants to play a built-in or saved garden; GardenStore.activeId is already set and saved */
  onPlay: ((gardenId: string, editTrack: boolean, trackId?: string) => void) | null = null;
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
  /** which options bar is built (they are rebuilt only when the tool / surface kind changes) */
  private optsMode = '';

  // garden being edited (working copy; GardenStore holds the saved version). null = the built-in garden.
  private def: GardenDef | null = null;
  private selId: string = BACK_GARDEN_ID;
  private readonly layer = new PaintLayer();
  private readonly histories = new Map<string, { undo: Snap[]; redo: Snap[] }>();
  private readonly thumbs = new Map<string, { key: string; canvas: HTMLCanvasElement }>();
  private saveTimer = 0;
  private saveState: 'saved' | 'pending' | 'error' = 'saved';

  // tools
  private readonly prefs = loadPrefs();
  private surface: Channel = this.prefs.surface;
  private tool: Tool = this.prefs.tool;
  private brush = this.prefs.brush;
  private showGrid = this.prefs.grid;
  private selPuddle = -1;
  private hoverPuddle = -1;
  private selCone = -1;
  private hoverCone = -1;
  private selObject = -1;
  private objectKind: SceneryKind = 'bush';
  private altDown = false;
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
      this.altDown = false;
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
    let id: string = active;
    if (circuitById(this.selId)) id = this.selId;
    else if (this.def && has(this.def.id)) id = this.def.id;
    else if (circuitById(active) || active === BACK_GARDEN_ID || has(active)) id = active;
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
    const g = this.layer.grid;
    return {
      ...this.def, paint: encodePaint(g.data), soft: encodeSoft(g.soft), heights: encodeHeights(g.height),
      scenery: this.def.scenery.map(o => ({ ...o })),
      puddles: this.def.puddles.map(copyPuddle), cones: this.def.cones.map(copyCone),
    };
  }

  /** Show a garden by id (custom id or 'default'). */
  selectGarden(id: string): void {
    if (this.drag) this.endDrag(true);
    this.commitSliderDrags();
    this.flushSave();
    const src = id === BACK_GARDEN_ID || circuitById(id) ? null : GardenStore.get(id);
    this.selPuddle = -1;
    this.hoverPuddle = -1;
    this.selCone = -1;
    this.hoverCone = -1;
    this.selObject = -1;
    this.lastPaint = null;
    if (!src) {
      this.def = null;
      this.selId = circuitById(id)?.id ?? BACK_GARDEN_ID;
    } else {
      this.def = {
        ...src, puddles: src.puddles.map((p) => clampPuddle(p, src.width, src.depth)),
        cones: src.cones.map((c) => clampCone(c, src.width, src.depth)),
      };
      this.selId = src.id;
      this.layer.setGrid(this.gridFor(src));
      const g = this.layer.grid;
      this.def.paint = encodePaint(g.data);
      this.def.soft = encodeSoft(g.soft);
      this.def.heights = encodeHeights(g.height);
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

  /** The paint, softness and height grids of a stored garden. */
  private gridFor(g: { width: number; depth: number; paint: string; soft: string; heights: string }): Grid {
    const grid = makeGrid(g.width, g.depth);
    const n = grid.w * grid.h;
    grid.data = decodePaint(g.paint, n);
    grid.soft = decodeSoft(g.soft, n);
    grid.height = decodeHeights(g.heights, n);
    return grid;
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
      soft: res.soft ? encodeSoft(res.soft) : '',
      heights: res.heights ? encodeHeights(res.heights) : '',
      puddles: res.puddles.slice(0, MAX_PUDDLES).map((p) => clampPuddle(p, sz.width, sz.depth)),
      scenery: [],
      cones: (res.cones ?? []).slice(0, MAX_CONES).map((c) => clampCone(c, sz.width, sz.depth)),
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
    const ok = !!back && back.paint === d.paint && back.soft === d.soft && back.heights === d.heights && back.width === d.width &&
      back.depth === d.depth && back.puddles.length === d.puddles.length && back.cones.length === d.cones.length &&
      JSON.stringify(back.scenery) === JSON.stringify(d.scenery);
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
        <button class="gd-btn" data-act="track" title="Save and open the track editor">Design track</button>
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
            <button class="gd-btn surf" data-surf="${HEIGHT}" title="Ground height — raise mounds and jumps, dig hollows (4)">${ICONS.height}<span>Height</span><span class="gd-kbd">4</span></button>
            <div class="gd-sep"></div>
            <button class="gd-btn" data-tool="brush" title="Brush — drag to paint (B)">${ICONS.brush}<span class="gd-tl">Brush</span></button>
            <button class="gd-btn" data-tool="line" title="Straight strip — drag to lay a track (L)">${ICONS.line}<span class="gd-tl">Line</span></button>
            <button class="gd-btn" data-tool="puddle" title="Puddles — draw, move, resize (P)">${ICONS.puddle}<span class="gd-tl">Puddle</span></button>
            <button class="gd-btn" data-tool="scenery" title="Objects — trees, bushes, rocks, lamps and shed (O)">${ICONS.scenery}<span class="gd-tl">Objects</span></button>
            <button class="gd-btn" data-tool="cone" title="Traffic cones — click to place one, drag for a row, drag a cone to move it (C)">${ICONS.cone}<span class="gd-tl">Cones</span></button>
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
            <div class="gd-sec-h"><span>Traffic cones</span><span class="gd-count" data-o="ccount"></span></div>
            <div data-o="cinfo"></div>
          </div>
          <div class="gd-sec">
            <div class="gd-sec-h"><span>Ground height</span><span class="gd-count" data-o="hcount"></span></div>
            <div data-o="hinfo"></div>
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
              <span><span class="gd-kbd">4</span></span><span>Ground height (hold <span class="gd-kbd">Alt</span> to lower)</span>
              <span><span class="gd-kbd">B</span><span class="gd-kbd">L</span><span class="gd-kbd">P</span><span class="gd-kbd">C</span><span class="gd-kbd">O</span></span><span>Brush · Line · Puddle · Cones · Objects</span>
              <span><span class="gd-kbd">F</span></span><span>Fill the garden with the surface (height: flatten)</span>
              <span><span class="gd-kbd">[</span><span class="gd-kbd">]</span></span><span>Brush size</span>
              <span><span class="gd-kbd">Shift</span></span><span>click: straight line · line: snap angle</span>
              <span><span class="gd-kbd">Space</span></span><span>drag to pan (or right-drag) · wheel zooms</span>
              <span><span class="gd-kbd">${MOD}</span><span class="gd-kbd">Z</span></span><span>Undo · with Shift: redo</span>
              <span><span class="gd-kbd">Del</span></span><span>Delete the selected item</span>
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
      const b = t.closest<HTMLElement>('[data-act],[data-tool],[data-surf],[data-lamps],[data-preset],[data-tpl],[data-hmode],[data-hpreset]');
      if (!b || !r.contains(b)) return;
      if (b instanceof HTMLButtonElement && (e as MouseEvent).detail > 0) b.blur();
      if (b.dataset.tool) this.setTool(b.dataset.tool as Tool);
      else if (b.dataset.surf) this.setSurface(Number(b.dataset.surf) as Channel);
      else if (b.dataset.hmode) this.setHeightMode(b.dataset.hmode === 'flatten' ? 'flatten' : 'raise');
      else if (b.dataset.hpreset) this.applyHeightPreset(b.dataset.hpreset);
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
        this.nameInput.value = this.def?.name ?? circuitById(this.selId)?.name ?? BACK_GARDEN_INFO.name;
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
      if (row && row.dataset.garden !== BACK_GARDEN_ID && !circuitById(row.dataset.garden!) && (e.target as HTMLElement).closest('.gd-gname')) this.startRename(row.dataset.garden!);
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
      case 'export': {
        if (this.drag) this.endDrag(true);
        this.commitSliderDrags();
        const circuit = circuitById(this.selId);
        const garden = gardenFile(circuit ? circuitGarden(circuit) : this.editingDef);
        downloadJSON(garden.name + '.garden', garden);
        break;
      }
      case 'forward':
      case 'reverse': {
        const circuit = circuitById(this.selId);
        if (circuit) this.play(false, circuitTracks(circuit)[act === 'forward' ? 0 : 1].id);
        break;
      }
      case 'track':
      case 'play':
        this.play(act === 'track');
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
        this.duplicate(this.selId);
        break;
      case 'del':
        if (this.def) this.askDelete(this.def.id);
        break;
      case 'pdel':
        if (this.selPuddle >= 0) this.deletePuddle(this.selPuddle);
        break;
      case 'object-delete':
        this.deleteObject();
        break;
      case 'cdel':
        if (this.selCone >= 0) this.deleteCone(this.selCone);
        break;
      case 'cclear':
        this.clearCones();
        break;
      case 'flatten':
        this.flattenGarden();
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
    this.nameInput.value = this.def?.name ?? circuitById(this.selId)?.name ?? BACK_GARDEN_INFO.name;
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
    for (const c of CIRCUITS) {
      rows.push(row(c.id, c.name, `${c.width} × ${c.depth} m`, `${live(c.id)}<span class="gd-tag builtin">BUILT-IN</span>`, ''));
    }
    rows.push(row(BACK_GARDEN_ID, BACK_GARDEN_INFO.name, `28 × 20 m`, `${live(BACK_GARDEN_ID)}<span class="gd-tag builtin">BUILT-IN</span>`, ''));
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
      rows.push(`<div class="gd-cta"><b>Design your own garden.</b> Choose a template or edit a copy of a built-in garden.
        <button class="gd-btn primary" data-act="new">${ICONS.newg}<span>New garden</span></button></div>`);
    }
    this.listEl.innerHTML = rows.join('');
    // thumbnails
    this.listEl.querySelectorAll<HTMLElement>('[data-thumb]').forEach((el) => {
      const id = el.dataset.thumb!;
      if (id === BACK_GARDEN_ID) el.innerHTML = backGardenSvg('gdl');
      else {
        const circuit = circuitById(id);
        const g = circuit ? circuitGarden(circuit) : customs.find((x) => x.id === id);
        if (g) el.appendChild(this.thumbFor(g));
      }
    });
  }

  private thumbFor(g: GardenDef): HTMLCanvasElement {
    const live = this.def && this.def.id === g.id ? this.def : g;
    const key = `${live.updated}|${live.width}|${live.depth}|${live.paint.length}|${live.soft.length}|${live.heights.length}|${live.puddles.length}|${live.cones.length}`;
    const hit = this.thumbs.get(g.id);
    if (hit && hit.key === key) return hit.canvas;
    const grid: Grid = this.def && this.def.id === g.id ? this.layer.grid : this.gridFor(g);
    const cv = renderThumb(grid, live.puddles, 58 * 2, 42 * 2, hit?.canvas, live.cones, live.scenery);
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
      <button class="gd-btn wide" data-act="export">Export garden</button>
      <button class="gd-btn" data-act="dup" title="Make a copy of this garden">${ICONS.copy}<span>Duplicate</span></button>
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
      const c = circuitById(this.selId);
      chips.push(`<span class="gd-chip">${c?.width ?? 28} × ${c?.depth ?? 20} m</span><span class="gd-chip">Built-in</span>`);
      if (playing) chips.push(`<span class="gd-chip active"><span class="gd-dot"></span>Playing now</span>`);
    }
    this.chipsEl.innerHTML = chips.join('');
    let label = this.selId === BACK_GARDEN_ID ? 'Play the back garden' : 'Play this garden';
    if (d && playing) label = 'Play with changes';
    this.playBtn.innerHTML = `${ICONS.play}<span>${label}</span>`;
    this.playBtn.title = 'Save and play this garden (the game reloads)';
  }

  private renderCard(): void {
    const circuit = circuitById(this.selId);
    if (circuit) {
      const garden = circuitGarden(circuit);
      const [forward] = circuitTracks(circuit);
      this.cardEl.innerHTML = `<div class="gd-card-in">
        <div class="gd-card-pic"></div>
        <h2>${esc(circuit.name)} <span class="gd-tag builtin">BUILT-IN</span></h2>
        <div class="gd-row">
          <button class="gd-btn primary" data-act="forward">${ICONS.play}<span>Race forward</span></button>
          <button class="gd-btn" data-act="reverse">Race reverse</button>
          <button class="gd-btn" data-act="dup">${ICONS.pencil}<span>Edit a copy</span></button>
        </div></div>`;
      this.cardEl.querySelector('.gd-card-pic')!.appendChild(circuitPreview(circuit, this.gridFor(garden), forward));
      this.sideBuiltin.innerHTML = `<div class="gd-sec">
        <div class="gd-sec-h">Circuit</div>
        <div class="gd-area"><b>${garden.width} × ${garden.depth} m</b><span>${fmtArea(garden.width * garden.depth)}</span></div>
        <div class="gd-feat">
          <div>Gates</div><div>${forward.gates.length}</div>
          <div>Dirt width</div><div>${fmtM(2 * circuit.halfWidth)} m</div>
          <div>Ridges</div><div>${circuit.ridges.length}</div>
          <div>Ponds</div><div>${garden.puddles.length}</div>
        </div>
        <div class="gd-note">Arrows show the forward route. Press M to switch tracks while playing.</div>
        <div class="gd-note">Edit a copy to change the terrain and objects. Both directions are included.</div>
        ${circuit.id === 'orchard-short' ? '<div class="gd-note"><span>For keyboard driving, choose <b>20 km/h</b> in Settings → Car setup.</span></div>' : ''}
      </div>`;
      return;
    }
    const f = BACK_GARDEN_INFO;
    const playing = GardenStore.activeId === BACK_GARDEN_ID;
    this.cardEl.innerHTML = `<div class="gd-card-in">
      <div class="gd-card-pic">${backGardenSvg('gdc')}</div>
      <h2>${esc(f.name)} <span class="gd-tag builtin">BUILT-IN</span>${playing ? '<span class="gd-tag live">PLAYING</span>' : ''}</h2>
      <p>${esc(f.blurb)}</p>
      <div class="gd-row">
        <button class="gd-btn primary" data-act="play">${ICONS.play}<span>Play the back garden</span></button>
        <button class="gd-btn" data-act="dup">${ICONS.pencil}<span>Edit a copy</span></button>
      </div></div>`;
    this.sideBuiltin.innerHTML = `
      <div class="gd-sec"><div class="gd-sec-h"><span>Built-in garden</span></div>
        <div class="gd-area"><b>28 × 20 m</b><span>${fmtArea(DEFAULT_AREA)}</span></div>
        <div class="gd-note">Copies include Dirt Patch Oval, terrain and movable scenery. Decorative planting and patio furniture stay in the original.</div>
      </div>
      <div class="gd-sec"><div class="gd-sec-h"><span>In this garden</span></div>
        <div class="gd-feat">${f.features.map(([a, b]) => `<div>${esc(a)}</div><div>${esc(b)}</div>`).join('')}</div>
      </div>`;
  }

  private renderToolbar(): void {
    if (!this.root) return;
    const painting = this.tool === 'brush' || this.tool === 'line';
    this.root.querySelectorAll<HTMLElement>('[data-surf]').forEach((b) => b.classList.toggle('on', Number(b.dataset.surf) === this.surface && painting));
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
    o.classList.remove('h');
    if (this.tool === 'scenery') {
      this.optsMode = 'scenery';
      this.brushRange = null;
      this.renderObjects();
      return;
    }
    if (this.tool === 'puddle') {
      this.optsMode = 'puddle';
      const n = this.def?.puddles.length ?? 0;
      const sel = this.selPuddle >= 0 && this.def ? this.def.puddles[this.selPuddle] : null;
      o.innerHTML = `<span class="gd-sw water"></span><span><b>${n}</b> of ${MAX_PUDDLES} puddles</span>
        ${sel ? `<div class="gd-sep"></div><span>Selected: <b>${(sel.rx * 2).toFixed(1)} × ${(sel.rz * 2).toFixed(1)} m</b></span>
        <button class="gd-btn sm danger" data-act="pdel" title="Delete the selected puddle (Del)">${ICONS.trash}<span>Delete</span></button>` : ''}`;
      this.brushRange = null;
      return;
    }
    if (this.tool === 'cone') {
      if (this.optsMode !== 'cone') {
        this.optsMode = 'cone';
        this.brushRange = null;
        o.innerHTML = `<span class="gd-sw cone"></span><span data-o="cn"></span>
          <div class="gd-sep"></div>
          <span class="gd-sl" title="Distance between the cones of a row (drag on the map to lay a row)">Row spacing</span>
          <div class="gd-rangewrap"><input type="range" class="gd-range" data-o="cgap" min="${CONE_GAP_MIN}" max="${CONE_GAP_MAX}" step="0.1" aria-label="Spacing of a row of cones"/></div>
          <span class="gd-val" data-o="cgapv"></span>
          <span data-o="csel"></span>`;
        const rg = o.querySelector<HTMLInputElement>('[data-o="cgap"]')!;
        rg.addEventListener('input', () => {
          this.prefs.coneGap = Number(rg.value);
          this.renderConeOpts();
          this.requestDraw();
        });
        rg.addEventListener('change', () => this.savePrefs());
        rg.addEventListener('pointerup', () => rg.blur());
      }
      this.renderConeOpts();
      return;
    }
    const mode = this.surface === HEIGHT ? 'height' : 'surface';
    o.classList.toggle('h', mode === 'height');
    if (this.optsMode !== mode || !this.brushRange) {
      this.optsMode = mode;
      if (mode === 'surface') {
        o.innerHTML = `<span class="gd-sl">Brush</span>
          <div class="gd-rangewrap"><input type="range" class="gd-range" data-o="brush" min="0" max="1000" step="1" aria-label="Brush size"/></div>
          <span class="gd-val" data-o="brushv"></span>
          <div class="gd-sep"></div>
          <span class="gd-sl" title="How easily the painted ground ruts">Softness</span>
          <div class="gd-rangewrap"><input type="range" class="gd-range soft" data-o="soft" min="0" max="${SOFT_MAX}" step="1" aria-label="Softness: how easily the ground ruts"/>
            <i class="gd-tick" style="left:calc(7px + (100% - 14px) * ${SOFT_NORMAL / SOFT_MAX})" title="Normal"></i></div>
          <span class="gd-word" data-o="softv"></span>
          <div class="gd-sep"></div>
          <button class="gd-btn sm" data-act="fill" title="Fill the whole garden with the selected surface and softness (F)">${ICONS.fill}<span data-o="filll"></span><span class="gd-kbd">F</span></button>`;
        const sr = o.querySelector<HTMLInputElement>('[data-o="soft"]')!;
        sr.addEventListener('input', () => {
          this.prefs.soft[this.surface as PaintKind] = Number(sr.value);
          this.renderBrush(false);
          this.renderHint();
        });
        sr.addEventListener('change', () => this.savePrefs());
        sr.addEventListener('pointerup', () => sr.blur());
      } else {
        o.innerHTML = `<div class="gd-seg" data-o="hmode">
            <button data-hmode="raise" title="Raise or lower the ground (hold Alt to invert)">${ICONS.height}Raise / lower</button>
            <button data-hmode="flatten" title="Pull the ground back to level">${ICONS.flatten}Flatten</button></div>
          <div class="gd-sep"></div>
          <span class="gd-sl">Radius</span>
          <div class="gd-rangewrap"><input type="range" class="gd-range" data-o="brush" min="0" max="1000" step="1" aria-label="Height brush radius"/></div>
          <span class="gd-val" data-o="brushv"></span>
          <div class="gd-sep"></div>
          <span class="gd-sl">Height</span>
          <div class="gd-rangewrap"><input type="range" class="gd-range soft" data-o="hamt" min="${-HAMOUNT_MAX / 10}" max="${HAMOUNT_MAX / 10}" step="1" aria-label="Height change in centimetres"/>
            <i class="gd-tick" style="left:calc(7px + (100% - 14px) * 0.5)" title="0"></i></div>
          <span class="gd-val" data-o="hamtv"></span>
          <div class="gd-sep"></div>
          ${HEIGHT_PRESETS.map(([id, name, r, mm]) => `<button class="gd-pill" data-hpreset="${id}" title="${name}: ${brushLabel(r)} radius, ${cmLabel(mm)}">${name}</button>`).join('')}`;
        const ar = o.querySelector<HTMLInputElement>('[data-o="hamt"]')!;
        ar.addEventListener('input', () => {
          this.prefs.hAmount = Number(ar.value) * 10;
          this.renderBrush(false);
          this.renderHint();
          this.requestDraw();
        });
        ar.addEventListener('change', () => this.savePrefs());
        ar.addEventListener('pointerup', () => ar.blur());
      }
      const rg = o.querySelector<HTMLInputElement>('[data-o="brush"]')!;
      rg.addEventListener('input', () => {
        if (this.surface === HEIGHT) this.prefs.hBrush = sliderToHBrush(Number(rg.value));
        else this.brush = sliderToBrush(Number(rg.value));
        this.renderBrush(false);
        this.renderHint();
        this.requestDraw();
      });
      rg.addEventListener('change', () => {
        this.prefs.brush = this.brush;
        this.savePrefs();
      });
      rg.addEventListener('pointerup', () => rg.blur());
      this.brushRange = rg;
    }
    this.renderBrush(true);
  }

  private renderBrush(moveSlider: boolean): void {
    if (!this.brushRange) return;
    const o = this.optsEl;
    const height = this.surface === HEIGHT;
    if (moveSlider) this.brushRange.value = String(height ? hBrushToSlider(this.prefs.hBrush) : brushToSlider(this.brush));
    this.brushRange.style.setProperty('--p', `${Number(this.brushRange.value) / 10}%`);
    const v = o.querySelector('[data-o="brushv"]');
    if (v) v.textContent = brushLabel(height ? this.prefs.hBrush : this.brush);
    if (height) {
      const flat = this.prefs.hMode === 'flatten';
      o.querySelectorAll<HTMLElement>('[data-hmode]').forEach((b) => b.classList.toggle('on', b.dataset.hmode === this.prefs.hMode));
      const ar = o.querySelector<HTMLInputElement>('[data-o="hamt"]');
      if (ar) {
        if (moveSlider) ar.value = String(this.prefs.hAmount / 10);
        ar.disabled = flat;
        ar.style.setProperty('--p', `${((this.prefs.hAmount + HAMOUNT_MAX) / (2 * HAMOUNT_MAX)) * 100}%`);
      }
      const av = o.querySelector('[data-o="hamtv"]');
      if (av) av.textContent = flat ? '—' : cmLabel(this.prefs.hAmount);
      o.querySelectorAll<HTMLElement>('[data-hpreset]').forEach((b) => {
        const p = HEIGHT_PRESETS.find((h) => h[0] === b.dataset.hpreset);
        b.classList.toggle('on', !!p && !flat && Math.abs(p[2] - this.prefs.hBrush) < 0.01 && p[3] === this.prefs.hAmount);
      });
      return;
    }
    const kind = this.surface as PaintKind;
    const sr = o.querySelector<HTMLInputElement>('[data-o="soft"]');
    const lvl = this.prefs.soft[kind];
    if (sr) {
      if (moveSlider) sr.value = String(lvl);
      sr.style.setProperty('--p', `${(lvl / SOFT_MAX) * 100}%`);
      sr.title = softnessBlurb(kind, lvl);
    }
    const sv = o.querySelector<HTMLElement>('[data-o="softv"]');
    if (sv) {
      sv.textContent = softnessWord(kind, lvl);
      sv.title = softnessBlurb(kind, lvl);
    }
    const f = o.querySelector('[data-o="filll"]');
    if (f) f.textContent = `Fill with ${SURFACE_NAMES[kind].toLowerCase()}`;
  }

  private renderObjects(): void {
    if (this.tool !== 'scenery' || !this.def) return;
    const box = this.optsEl;
    const item = this.def.scenery[this.selObject];
    const options = Object.entries(SCENERY).map(([k, label]) =>
      `<option value="${k}"${this.objectKind === k ? ' selected' : ''}>${label}</option>`).join('');
    box.innerHTML = `<span>Add</span><select aria-label="Object to place">${options}</select>
      ${item ? `<div class="gd-sep"></div><b>${SCENERY[item.kind]}</b>
        ${item.radius ? `<label class="gd-radius">Radius <input type="number" min="${item.kind === 'bush' ? 0.25 : 0.15}"
          max="${item.kind === 'bush' ? 1.25 : 0.8}" step="0.01" value="${item.radius}" aria-label="Object radius"> m</label>` : ''}
        <button class="gd-btn sm danger" data-act="object-delete">${ICONS.trash}<span>Delete</span></button>` : '<span>Click to place or drag to move</span>'}`;
    const select = box.querySelector('select')!;
    select.onchange = () => {
      this.objectKind = select.value as SceneryKind;
      this.selObject = -1;
      this.renderObjects();
      this.requestDraw();
    };
    const size = box.querySelector('input');
    if (size) size.onkeydown = e => {
      if (e.key === 'Enter') size.blur();
      if (e.key === 'Escape') size.value = size.defaultValue;
    };
    if (size && item) size.onchange = () => {
      if (!this.def || !Number.isFinite(size.valueAsNumber)) return this.renderObjects();
      const before = this.snap();
      const { width, depth } = this.def;
      this.def.scenery[this.selObject] = clampScenery({ ...item, radius: size.valueAsNumber }, width, depth);
      this.commit(before, false);
    };
  }

  private deleteObject(): void {
    const d = this.def;
    if (!d || this.drag || !d.scenery[this.selObject]) return;
    const before = this.snap();
    d.scenery.splice(this.selObject, 1);
    this.selObject = -1;
    this.commit(before, false);
  }

  private startObjectDrag(d: GardenDef, id: number, x: number, z: number): void {
    const before = this.snap();
    const index = pickObject(d.scenery, x, z, this.view.scale);
    if (index < 0) {
      if (Math.abs(x) > d.width / 2 || Math.abs(z) > d.depth / 2) return;
      const kind = this.objectKind;
      const limit = sceneryLimit(d.scenery, kind);
      if (limit) return this.toast(limit, true);
      const item = { id: GardenStore.newId(), kind, x, z };
      d.scenery.push(clampScenery(item, d.width, d.depth));
    }
    this.selObject = index < 0 ? d.scenery.length - 1 : index;
    const o = d.scenery[this.selObject];
    this.drag = { kind: 'object', id, index: this.selObject, ox: o.x - x, oz: o.z - z, before, moved: index < 0 };
    this.renderObjects();
  }

  private renderConeOpts(): void {
    const o = this.optsEl;
    const d = this.def;
    const n = d?.cones.length ?? 0;
    const cn = o.querySelector('[data-o="cn"]');
    if (cn) cn.innerHTML = `<b>${n}</b> of ${MAX_CONES} cones`;
    const rg = o.querySelector<HTMLInputElement>('[data-o="cgap"]');
    if (rg) {
      if (document.activeElement !== rg) rg.value = String(this.prefs.coneGap);
      rg.style.setProperty('--p', `${((this.prefs.coneGap - CONE_GAP_MIN) / (CONE_GAP_MAX - CONE_GAP_MIN)) * 100}%`);
    }
    const gv = o.querySelector('[data-o="cgapv"]');
    if (gv) gv.textContent = `${this.prefs.coneGap.toFixed(1)} m`;
    const cs = o.querySelector('[data-o="csel"]');
    if (cs) {
      cs.innerHTML = this.selCone >= 0 && d?.cones[this.selCone]
        ? `<button class="gd-btn sm danger" data-act="cdel" title="Delete the selected cone (Del)">${ICONS.trash}<span>Delete cone</span></button>`
        : '';
    }
  }

  private renderSide(): void {
    if (!this.def) return;
    this.renderSize();
    this.renderStats();
    this.renderPuddles();
    this.renderCones();
    this.renderObjects();
    this.renderHeights();
    this.renderLamps();
    this.renderBump();
  }

  private renderCones(): void {
    const d = this.def;
    if (!d || !this.root) return;
    this.root.querySelector<HTMLElement>('[data-o="ccount"]')!.textContent = `${d.cones.length} / ${MAX_CONES}`;
    const el = this.root.querySelector<HTMLElement>('[data-o="cinfo"]')!;
    el.innerHTML = d.cones.length
      ? `<div class="gd-note">${ICONS.info}<span>Light plastic cones: the car knocks them over and pushes them about. Restarting a lap (<span class="gd-kbd">T</span>) sets them up again. In the track planner, gates snap to them.</span></div>
        <div class="gd-row" style="margin-top:8px"><button class="gd-btn sm danger" data-act="cclear" title="Remove every cone">${ICONS.trash}<span>Remove all cones</span></button></div>`
      : `<div class="gd-empty">No cones yet. Pick <b>Cones</b> (<span class="gd-kbd">C</span>): click to place one, drag to set out a row — slaloms, chicanes, gates for the track planner.</div>`;
    if (this.tool === 'cone') this.renderConeOpts();
  }

  private renderHeights(): void {
    const d = this.def;
    if (!d || !this.root) return;
    const L = this.layer;
    const raised = L.raised;
    this.root.querySelector<HTMLElement>('[data-o="hcount"]')!.textContent = raised ? `${cmLabel(L.minHeight).replace(' cm', '')} … ${cmLabel(L.maxHeight)}` : 'flat';
    const el = this.root.querySelector<HTMLElement>('[data-o="hinfo"]')!;
    el.innerHTML = raised
      ? `<div class="gd-area"><b>${fmtArea(raised * 0.01)}</b><span>shaped</span></div>
        <div class="gd-row" style="margin-top:8px"><button class="gd-btn sm" data-act="flatten" title="Level the whole garden (undoable)">${ICONS.flatten}<span>Flatten all</span></button></div>`
      : `<div class="gd-empty">Flat ground. Pick <b>Height</b> (<span class="gd-kbd">4</span>) to raise mounds and jumps or dig hollows — one click with the <b>Jump</b> preset makes a jump like the one in the back garden; the line tool lays ridges.</div>`;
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
    const height = this.surface === HEIGHT;
    const sname = height ? '' : `${softnessWord(this.surface, this.prefs.soft[this.surface as PaintKind]).toLowerCase()} ${SURFACE_NAMES[this.surface as PaintKind].toLowerCase()}`;
    const flat = this.prefs.hMode === 'flatten';
    const amt = this.prefs.hAmount;
    const hverb = flat ? 'flatten the ground' : amt === 0 ? 'change the ground (set a height first)' : `${amt > 0 ? 'raise' : 'lower'} the ground by ${cmLabel(Math.abs(amt)).replace('+', '')}`;
    let h: string;
    const d = this.drag;
    if (this.spaceDown || d?.kind === 'pan') h = 'Drag to <b>pan</b> · wheel zooms · <b>0</b> fits the garden';
    else if (this.tool === 'brush' && height) {
      const click = flat ? 'smooths mounds and hollows back to level' : amt >= 0 ? 'one click makes a mound (<b>Jump</b>: like the back garden’s)' : 'one click digs a hollow';
      h = `Drag to <b>${hverb}</b> — ${click} · <b>Alt</b> inverts · <b>[ ]</b> radius · <b>L</b> line: a ridge · <b>1 2 3</b> back to surfaces`;
    }
    else if (this.tool === 'brush') h = `Drag to paint <b>${sname}</b> · <b>Shift</b>-click: straight line · <b>[ ]</b> brush size · <b>1 2 3</b> lawn / dirt / gravel · <b>4</b> height · <b>F</b> fill`;
    else if (this.tool === 'line') {
      h = d?.kind === 'line'
        ? `Release to lay the ${height ? 'ridge' : 'strip'} · hold <b>Shift</b> to snap the angle · <b>Esc</b> cancels`
        : height
          ? `Drag to lay a straight ridge or trench (${hverb}) ${(this.prefs.hBrush * 2).toFixed(1)} m wide · <b>Alt</b> inverts · <b>[ ]</b> width · <b>B</b> brush`
          : `Drag to lay a straight <b>${sname}</b> strip ${(this.brush * 2).toFixed(1)} m wide — quick tracks · <b>[ ]</b> width · <b>B</b> brush · <b>P</b> puddles`;
    } else if (this.tool === 'scenery') {
      h = 'Click empty ground to add · drag to move · arrows nudge · <b>Del</b> removes · <b>Esc</b> deselects';
    } else if (this.tool === 'cone') {
      const n = this.def.cones.length;
      if (d?.kind === 'cnew') h = d.row ? 'Release to set out the row · <b>Shift</b> snaps the angle · <b>Esc</b> cancels' : 'Release to place the cone · drag further for a row';
      else if (this.selCone >= 0) h = 'Drag the cone to move it · <b>Del</b> removes it · arrows nudge · click empty ground for another cone';
      else if (n >= MAX_CONES) h = `That’s the maximum of ${MAX_CONES} cones — drag one to move it, or delete some`;
      else h = `Click to place a <b>traffic cone</b> · drag to set out a row ${this.prefs.coneGap.toFixed(1)} m apart · drag a cone to move it · the car knocks them over`;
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
    if (t !== 'cone') this.selCone = -1;
    if (t !== 'scenery') this.selObject = -1;
    this.prefs.tool = t;
    this.savePrefs();
    this.renderToolbar();
    this.renderPuddles();
    this.renderHint();
    this.updateCursorStyle();
    this.requestDraw();
  }

  private setSurface(k: Channel): void {
    this.surface = k;
    if (this.tool !== 'brush' && this.tool !== 'line') this.setTool('brush');
    this.prefs.surface = k;
    this.savePrefs();
    this.renderToolbar();
    this.renderHint();
    this.requestDraw();
  }

  private setBrush(r: number): void {
    if (this.surface === HEIGHT) this.prefs.hBrush = roundHBrush(r);
    else this.brush = roundBrush(r);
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
    if (this.surface === HEIGHT) {
      this.flattenGarden();
      return;
    }
    if (this.drag) this.endDrag(true);
    const kind = this.surface as PaintKind;
    const before = this.snap();
    const word = softnessWord(kind, this.prefs.soft[kind]).toLowerCase();
    if (!this.layer.fill(kind, this.prefs.soft[kind])) {
      this.toast(`The garden is already all ${word} ${SURFACE_NAMES[kind].toLowerCase()}`);
      return;
    }
    this.commit(before, true);
    this.toast(`Filled with ${word} ${SURFACE_NAMES[kind].toLowerCase()} — ${MOD}+Z undoes it`);
  }

  /** Level the whole garden (undoable). */
  private flattenGarden(): void {
    if (!this.def) return;
    if (this.drag) this.endDrag(true);
    const before = this.snap();
    if (!this.layer.flattenAll()) {
      this.toast('The ground is already flat');
      return;
    }
    this.commit(before, true);
    this.toast(`Ground flattened — ${MOD}+Z undoes it`);
  }

  private setHeightMode(m: HeightMode): void {
    this.prefs.hMode = m;
    this.savePrefs();
    this.renderBrush(true);
    this.renderHint();
    this.requestDraw();
  }

  private applyHeightPreset(id: string): void {
    const p = HEIGHT_PRESETS.find((h) => h[0] === id);
    if (!p) return;
    this.prefs.hBrush = p[2];
    this.prefs.hAmount = p[3];
    this.prefs.hMode = 'raise';
    this.savePrefs();
    this.renderBrush(true);
    this.renderHint();
    this.requestDraw();
    this.toast(`${p[1]}: ${brushLabel(p[2])} radius, ${cmLabel(p[3])} — click on the map`);
  }

  // ---- cones -------------------------------------------------------------------------------------------

  private hitCone(sx: number, sy: number): number {
    const d = this.def;
    if (!d) return -1;
    const R = conePickRadius(this.view);
    let best = -1;
    let bd = R * R;
    for (let i = 0; i < d.cones.length; i++) {
      const c = d.cones[i];
      const dd = (toSX(this.view, c.x) - sx) ** 2 + (toSY(this.view, c.z) - sy) ** 2;
      if (dd <= bd) {
        bd = dd;
        best = i;
      }
    }
    return best;
  }

  private deleteCone(i: number): void {
    const d = this.def;
    if (!d || i < 0 || i >= d.cones.length) return;
    const before = this.snap();
    d.cones.splice(i, 1);
    this.selCone = -1;
    this.hoverCone = -1;
    this.commit(before, false);
  }

  private clearCones(): void {
    const d = this.def;
    if (!d || !d.cones.length) return;
    const before = this.snap();
    const n = d.cones.length;
    d.cones = [];
    this.selCone = -1;
    this.hoverCone = -1;
    this.commit(before, false);
    this.toast(`Removed ${n} cone${n === 1 ? '' : 's'} — ${MOD}+Z undoes it`);
  }

  private nudgeCone(dx: number, dz: number): void {
    const d = this.def;
    if (!d || this.selCone < 0 || !d.cones[this.selCone]) return;
    const before = this.snap();
    const c = d.cones[this.selCone];
    d.cones[this.selCone] = clampCone({ x: c.x + dx, z: c.z + dz }, d.width, d.depth);
    this.commit(before, false);
  }

  /** Height change (mm) of a stroke started now: the slider value, inverted while Alt is held. */
  private heightAmount(alt: boolean): number {
    return alt ? -this.prefs.hAmount : this.prefs.hAmount;
  }

  /** The cones a "new cones" drag would place (one for a click, else a row). */
  private draftCones(d: Extract<Drag, { kind: 'cnew' }>): ConeDef[] {
    const def = this.def!;
    const room = MAX_CONES - def.cones.length;
    if (room <= 0) return [];
    const spots = d.row ? coneRow(d.ax, d.az, d.bx, d.bz, this.prefs.coneGap, room) : [{ x: d.ax, z: d.az }];
    return spots.map((c) => clampCone(c, def.width, def.depth));
  }

  // ---- history / commit / save ----------------------------------------------------------------------

  private snap(): Snap {
    const d = this.def!;
    return {
      width: d.width, depth: d.depth, paint: d.paint, soft: d.soft, heights: d.heights, puddles: d.puddles.map(copyPuddle),
      scenery: d.scenery.map(o => ({ ...o })), cones: d.cones.map(copyCone), lamps: d.lamps, bumpiness: d.bumpiness,
    };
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

  /** An edit finished: record `before` for undo, bring the encoded grids up to date, autosave, refresh. */
  private commit(before: Snap | null, paintChanged: boolean): void {
    const d = this.def;
    if (!d) return;
    if (paintChanged) {
      this.layer.refreshStats();
      const g = this.layer.grid;
      d.paint = encodePaint(g.data);
      d.soft = encodeSoft(g.soft);
      d.heights = encodeHeights(g.height);
    }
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
    const paintChanged = s.paint !== d.paint || s.soft !== d.soft || s.heights !== d.heights;
    d.width = s.width;
    d.depth = s.depth;
    d.paint = s.paint;
    d.soft = s.soft;
    d.heights = s.heights;
    d.puddles = s.puddles.map(copyPuddle);
    d.cones = s.cones.map(copyCone);
    d.scenery = s.scenery;
    this.selObject = -1;
    d.lamps = s.lamps;
    d.bumpiness = s.bumpiness;
    if (sizeChanged || paintChanged) this.layer.setGrid(this.gridFor(s));
    if (this.selPuddle >= d.puddles.length) this.selPuddle = -1;
    if (this.selCone >= d.cones.length) this.selCone = -1;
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
    this.sizeBase = { snap: this.snap(), grid: { ...g, data: g.data.slice(), soft: g.soft.slice(), height: g.height.slice() } };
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
    const bg = base.grid;
    g.data = resizePaint(bg.data, bg.w, bg.h, g.w, g.h, PAINT.grass);
    g.soft = resizeGrid(bg.soft, bg.w, bg.h, g.w, g.h, SOFT_NORMAL);
    g.height = resizeGrid(bg.height, bg.w, bg.h, g.w, g.h, 0);
    this.layer.setGrid(g);
    d.width = sz.width;
    d.depth = sz.depth;
    d.puddles = base.snap.puddles.map((p) => clampPuddle(p, sz.width, sz.depth));
    // cones keep their place relative to the centre (pulled inside a shrinking fence)
    d.scenery = base.snap.scenery.map(o => clampScenery(o, sz.width, sz.depth));
    d.cones = base.snap.cones.map((c) => clampCone(c, sz.width, sz.depth));
    // keep the zoom while the garden fits, so the change in size is visible
    this.layout();
    const v = this.view;
    if (sz.width * v.scale > v.w - 40 || sz.depth * v.scale > v.h - 150) this.fit();
    else this.clampView();
    this.renderSize();
    this.scheduleStats();
    this.renderPuddles();
    this.renderCones();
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
    const circuit = circuitById(id);
    const src = circuit ? circuitGarden(circuit) : id === BACK_GARDEN_ID ? editableBackGarden() : GardenStore.get(id);
    if (!src) return;
    const copy: GardenDef = {
      ...src, basedOn: circuit || id === BACK_GARDEN_ID ? id : src.basedOn,
      id: GardenStore.newId(), name: this.uniqueName(`${src.name} copy`), puddles: src.puddles.map(copyPuddle),
      cones: src.cones.map(copyCone), updated: Date.now(),
    };
    GardenStore.save(copy);
    if (!GardenStore.get(copy.id)) {
      this.toast('Could not save a copy. Check browser storage.', true);
      return;
    }
    this.selectGarden(copy.id);
    this.toast(`Duplicated as “${copy.name}”`);
  }

  private askDelete(id: string): void {
    const g = id === this.def?.id ? this.def : GardenStore.get(id);
    if (!g) return;
    const playing = GardenStore.activeId === id;
    this.confirm(
      `Delete “${esc(g.name)}”?`,
      `The garden and its paint are removed from this browser. This cannot be undone.${playing ? ' You are playing it right now: the game keeps it until the next reload, then Orchard Circuit returns.' : ''}`,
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

  private play(editTrack: boolean, trackId?: string): void {
    if (this.drag) this.endDrag(true);
    this.commitSliderDrags();
    if (this.def && this.saveState !== 'saved') {
      this.saveState = 'pending';
      this.flushSave();
    }
    if (this.def && this.saveState !== 'saved') return;
    const id = this.selId;
    GardenStore.activeId = id;
    if (GardenStore.activeId !== id) {
      this.toast('Could not switch gardens. Check browser storage.', true);
      return;
    }
    this.renderList();
    this.renderChips();
    if (this.onPlay) this.onPlay(id, editTrack, trackId);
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
        const from = e.shiftKey && this.lastPaint ? this.lastPaint : { x, z };
        if (this.surface === HEIGHT) {
          const hs = this.layer.beginHeight();
          const amount = this.heightAmount(e.altKey);
          const changed = this.layer.heightStroke(hs, from.x, from.z, x, z, this.prefs.hBrush, amount, this.prefs.hMode === 'flatten');
          this.drag = { kind: 'paint', id, x, z, before, changed, hs, amount };
        } else {
          const kind = this.surface as PaintKind;
          const changed = this.layer.stroke(from.x, from.z, x, z, this.brush, kind, this.prefs.soft[kind]);
          this.drag = { kind: 'paint', id, x, z, before, changed, hs: null, amount: 0 };
          if (changed) this.scheduleStats();
        }
      } else if (this.tool === 'line') {
        this.drag = { kind: 'line', id, ax: x, az: z, bx: x, bz: z, amount: this.heightAmount(e.altKey) };
      } else if (this.tool === 'scenery') {
        this.startObjectDrag(this.def, id, x, z);
      } else if (this.tool === 'cone') {
        const hit = this.hitCone(sx, sy);
        if (hit >= 0) {
          this.selCone = hit;
          const c = this.def.cones[hit];
          this.drag = { kind: 'cmove', id, index: hit, ox: c.x - x, oz: c.z - z, before: this.snap(), moved: false };
        } else {
          this.selCone = -1;
          if (this.def.cones.length >= MAX_CONES) this.toast(`A garden can have at most ${MAX_CONES} cones`, true);
          else this.drag = { kind: 'cnew', id, ax: x, az: z, bx: x, bz: z, sx, sy, row: false };
        }
        this.renderConeOpts();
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
      const flatten = this.prefs.hMode === 'flatten';
      for (const ev of list) {
        const x = toWX(this.view, ev.clientX - rc.left);
        const z = toWZ(this.view, ev.clientY - rc.top);
        if (d.hs) {
          if (this.layer.heightStroke(d.hs, d.x, d.z, x, z, this.prefs.hBrush, d.amount, flatten)) d.changed = true;
        } else {
          const kind = this.surface as PaintKind;
          if (this.layer.stroke(d.x, d.z, x, z, this.brush, kind, this.prefs.soft[kind])) d.changed = true;
        }
        d.x = x;
        d.z = z;
      }
      if (d.changed && !d.hs) this.scheduleStats();
    }
    this.setCursor(sx, sy);
    const x = this.cursor.x;
    const z = this.cursor.z;
    if (!d) {
      if (this.tool === 'scenery') this.updateCursorStyle();
      if (this.tool === 'cone' && !this.spaceDown) {
        const hc = this.hitCone(sx, sy);
        if (hc !== this.hoverCone) {
          this.hoverCone = hc;
          this.updateCursorStyle();
        }
      }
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
      case 'cnew': {
        // a click places one cone; dragging further than a few pixels sets out a row
        if (!d.row && Math.hypot(sx - d.sx, sy - d.sy) > 8) d.row = true;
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
      case 'object': {
        const o = def.scenery[d.index];
        def.scenery[d.index] = clampScenery({ ...o, x: x + d.ox, z: z + d.oz }, def.width, def.depth);
        d.moved = true;
        break;
      }
      case 'cmove': {
        const c = def.cones[d.index];
        if (!c) break;
        def.cones[d.index] = clampCone({ x: x + d.ox, z: z + d.oz }, def.width, def.depth);
        d.moved = true;
        break;
      }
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
            let changed: boolean;
            if (this.surface === HEIGHT) {
              const hs = this.layer.beginHeight();
              changed = this.layer.heightStroke(hs, d.ax, d.az, d.bx, d.bz, this.prefs.hBrush, d.amount, this.prefs.hMode === 'flatten');
            } else {
              const kind = this.surface as PaintKind;
              changed = this.layer.stroke(d.ax, d.az, d.bx, d.bz, this.brush, kind, this.prefs.soft[kind]);
            }
            if (changed) this.commit(before, true);
            this.lastPaint = { x: d.bx, z: d.bz };
          }
          break;
        case 'cnew':
          if (apply) {
            const spots = this.draftCones(d);
            if (spots.length) {
              const before = this.snap();
              def.cones.push(...spots);
              this.selCone = spots.length === 1 ? def.cones.length - 1 : -1;
              this.commit(before, false);
              if (d.row && def.cones.length >= MAX_CONES) this.toast(`That’s the maximum of ${MAX_CONES} cones`);
            }
          }
          this.renderConeOpts();
          break;
        case 'object':
          if (!apply) {
            def.scenery = d.before.scenery;
            this.selObject = -1;
            this.renderObjects();
          } else if (d.moved) this.commit(d.before, false);
          break;
        case 'cmove':
          if (d.moved) this.commit(d.before, false);
          this.renderConeOpts();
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
    else if (this.tool === 'scenery' && this.def) {
      cur = d?.kind === 'object' || pickObject(this.def.scenery, this.cursor.x, this.cursor.z, this.view.scale) >= 0 ? 'move' : 'crosshair';
    }
    else if (this.tool === 'cone') cur = d?.kind === 'cmove' || this.hoverCone >= 0 ? 'move' : 'crosshair';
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
    const typing = !!tgt && !!this.root?.contains(tgt) && (tgt.tagName === 'SELECT' || tgt.tagName === 'TEXTAREA' || (tgt.tagName === 'INPUT' && (tgt as HTMLInputElement).type !== 'range'));
    if (typing) return;
    e.stopImmediatePropagation();
    if (this.modalKind !== 'none') {
      if (e.key === 'Escape') this.closeModal();
      else if (e.key === 'Enter') this.modalOk();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const custom = !!this.def;
    if (e.key === 'Alt') {
      // Alt inverts the height brush (and must not focus the browser menu)
      e.preventDefault();
      if (!this.altDown) {
        this.altDown = true;
        this.requestDraw();
      }
      return;
    }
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
          } else if (this.selObject >= 0) {
            this.selObject = -1;
            this.renderObjects();
            this.requestDraw();
          } else if (this.selCone >= 0) {
            this.selCone = -1;
            this.renderConeOpts();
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
        case 'KeyO':
          if (!mod && custom) this.setTool('scenery');
          else handled = false;
          break;
        case 'KeyC':
          if (!mod && custom) this.setTool('cone');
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
          else if (this.selObject >= 0) this.deleteObject();
          else if (this.selCone >= 0) this.deleteCone(this.selCone);
          break;
        case 'ArrowLeft':
        case 'ArrowRight':
        case 'ArrowUp':
        case 'ArrowDown': {
          const s = e.shiftKey ? 1 : 0.1;
          const dx = e.code === 'ArrowLeft' ? -s : e.code === 'ArrowRight' ? s : 0;
          const dz = e.code === 'ArrowUp' ? -s : e.code === 'ArrowDown' ? s : 0;
          if (this.selPuddle >= 0 && !mod) this.nudgePuddle(dx, dz);
          else if (this.selObject >= 0 && !mod && this.def && !this.drag) {
            const before = this.snap(), obj = this.def.scenery[this.selObject];
            this.def.scenery[this.selObject] = clampScenery({ ...obj, x: obj.x + dx, z: obj.z + dz }, this.def.width, this.def.depth);
            this.commit(before, false);
          }
          else if (this.selCone >= 0 && !mod) this.nudgeCone(dx, dz);
          else handled = false;
          break;
        }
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
    if (e.key === 'Alt' && this.altDown) {
      this.altDown = false;
      if (this.isOpen) this.requestDraw();
    }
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
      <p>Choose a layout. You can change the surfaces and add objects later.</p>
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

    // puddles, lamps, cones
    for (const p of def.puddles) drawPuddle(ctx, v, p);
    if (def.lamps === 'fence') drawLamps(ctx, v, fenceLampSpots(def.width, def.depth));
    ctx.save();
    ctx.translate(toSX(v, 0), toSY(v, 0));
    ctx.scale(v.scale, v.scale);
    drawScenery(ctx, def.scenery, this.selObject);
    ctx.restore();
    const coneTool = this.tool === 'cone';
    drawCones(ctx, v, def.cones, coneTool ? this.selCone : -1, coneTool && !this.drag ? this.hoverCone : -1);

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
    if (d?.kind === 'cnew') drawConeDraft(ctx, v, this.draftCones(d), d.ax, d.az, d.bx, d.bz, MAX_CONES - def.cones.length);
    const showCursor = (this.tool === 'brush' || this.tool === 'line') && this.cursor.inside && !this.spaceDown && d?.kind !== 'pan';
    if (this.surface === HEIGHT) {
      const flatten = this.prefs.hMode === 'flatten';
      const amount = d?.kind === 'paint' || d?.kind === 'line' ? d.amount : this.heightAmount(this.altDown);
      const color = flatten ? 'rgb(200,200,190)' : amount >= 0 ? 'rgb(255,196,92)' : 'rgb(110,170,255)';
      if (d?.kind === 'line') drawStripPreview(ctx, v, d.ax, d.az, d.bx, d.bz, this.prefs.hBrush, color);
      else if (showCursor) {
        drawHeightCursor(ctx, v, this.cursor.x, this.cursor.z, this.prefs.hBrush, amount, flatten, heightAtCell(this.layer.grid, this.cursor.x, this.cursor.z));
      }
    } else {
      const color = SURFACE_CSS[this.surface];
      if (d?.kind === 'line') drawStripPreview(ctx, v, d.ax, d.az, d.bx, d.bz, this.brush, color);
      else if (showCursor) drawBrushCursor(ctx, v, this.cursor.x, this.cursor.z, this.brush, color);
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
