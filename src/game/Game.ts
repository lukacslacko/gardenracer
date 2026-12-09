// Orchestrates all modules: construction order, fixed-tick simulation, per-frame update order, actions,
// URL/test hooks. Owner: integrator. Module owners should not need to change this file; if they must, keep the
// change minimal and mention it in their report.
import * as THREE from 'three';
import { QUALITY_PRESETS, TICK_DT, type QualityLevel, type QualitySettings } from '../core/config';
import { bus } from '../core/events';
import { parseParams, type GameParams } from '../core/params';
import { makeControlInput, makeSurfaceSample, type TrackDef, type VehicleState } from '../core/types';
import { AudioEngine } from '../audio/AudioEngine';
import { Particles } from '../fx/Particles';
import { Grass } from '../ground/Grass';
import { GroundSim } from '../ground/GroundSim';
import { GroundTextures } from '../ground/GroundTextures';
import { TerrainRenderer } from '../ground/TerrainRenderer';
import { GroundPersistence } from '../persist/Persistence';
import { Lighting } from '../render/Lighting';
import { RenderPipeline } from '../render/RenderPipeline';
import { GateMarkers } from '../track/GateMarkers';
import { LapTimer } from '../track/LapTimer';
import { TrackEditor } from '../track/TrackEditor';
import { TrackStore } from '../track/TrackStore';
import { startPose } from '../track/trackGeom';
import { Hud, type HudData } from '../ui/Hud';
import { CarModel } from '../vehicle/CarModel';
import { VehiclePhysics } from '../vehicle/VehiclePhysics';
import { DEFAULT_SPEC } from '../vehicle/VehicleSpec';
import { Garden } from '../world/Garden';
import { SPAWN } from '../world/layout';
import { Autopilot } from './Autopilot';
import { CameraRig } from './CameraRig';
import { Input, type GameAction } from './Input';

const QUALITY_KEY = 'gardenracer.quality';
/** night factor (0 day .. 1 night) above which the headlights come on by themselves, and below which they go off */
const HEADLIGHTS_ON_NIGHT = 0.06;
const HEADLIGHTS_OFF_NIGHT = 0.02;

export class Game {
  ready = false;
  readonly params: GameParams;
  readonly quality: QualitySettings;

  pipeline!: RenderPipeline;
  lighting!: Lighting;
  ground!: GroundSim;
  groundTex!: GroundTextures;
  terrain!: TerrainRenderer;
  grass!: Grass;
  garden!: Garden;
  physics!: VehiclePhysics;
  car!: CarModel;
  ghost!: CarModel;
  particles!: Particles;
  cameraRig!: CameraRig;
  input!: Input;
  hud!: Hud;
  audio!: AudioEngine;
  trackStore!: TrackStore;
  lapTimer!: LapTimer;
  editor!: TrackEditor;
  gateMarkers!: GateMarkers;
  persistence!: GroundPersistence;
  readonly autopilot = new Autopilot();

  paused = false;
  /** simulation time (s) */
  time = 0;
  /** render-interpolated vehicle state (pose lerped between ticks; wheels shared with physics.state) */
  renderState!: VehicleState;

  private acc = 0;
  private lampsVisible = true;
  private carLightsVisible = true;
  private prewarmed = false;
  /** light states (bit 1 lamps, bit 2 car lights) still to be drawn once as warm-up frames */
  private readonly warmStates: number[] = [];
  /** devicePixelRatio the pipeline was last sized for */
  private dpr = 1;
  /** frames since the track planner opened (0 = closed) */
  private plannerFrames = 0;
  /** driver hints: time upside down / stuck with throttle, and the pause before the next hint */
  private upsideT = 0;
  private stuckT = 0;
  private hintCooldown = 0;
  /** true while TrackEditor.activate() runs ("Race this track"): its onTrackChanged puts the car on the start line */
  private activating = false;
  private reloading = false;
  private contextLost = false;
  private contextTimer: number | null = null;
  private pendingSave: Promise<void> | null = null;
  private readonly hudData: HudData = {
    speed: 0, cameraLabel: '', lap: null, fps: 60, night: 0, paused: false, headlights: false, muted: false,
  };
  private lastFrame = 0;
  private fps = 60;
  private frameMs = 16;
  private readonly apControl = makeControlInput();
  private container!: HTMLElement;

  constructor(params: GameParams = parseParams(location.search)) {
    this.params = params;
    let level: QualityLevel = params.quality ?? 'high';
    if (!params.quality) {
      try {
        const saved = localStorage.getItem(QUALITY_KEY) as QualityLevel | null;
        if (saved && saved in QUALITY_PRESETS) level = saved;
      } catch {
        /* ignore */
      }
    }
    this.quality = { ...QUALITY_PRESETS[level] };
  }

  async init(container: HTMLElement): Promise<void> {
    this.container = container;
    const q = this.quality;
    const t0 = performance.now();

    this.pipeline = new RenderPipeline(container, q);
    const scene = this.pipeline.scene;
    const renderer = this.pipeline.renderer;
    this.lighting = new Lighting(scene, renderer, q);

    this.ground = new GroundSim();
    this.persistence = new GroundPersistence(this.ground);
    if (!this.params.fresh) {
      try {
        await this.persistence.load();
      } catch (e) {
        console.warn('[game] could not load saved garden', e);
      }
    }
    this.groundTex = new GroundTextures(this.ground, renderer);
    this.terrain = new TerrainRenderer(scene, this.ground, this.groundTex, q);
    this.grass = new Grass(scene, this.ground, this.groundTex, q);
    this.garden = new Garden(scene, this.ground, q, renderer);
    this.garden.setGroundUniforms(this.groundTex.uniforms);
    this.ground.waterDepthProvider = (x, z) => this.garden.waterDepthAt(x, z);

    this.physics = new VehiclePhysics(this.ground, DEFAULT_SPEC);
    this.car = new CarModel(DEFAULT_SPEC, { quality: q });
    scene.add(this.car.root);
    this.ghost = new CarModel(DEFAULT_SPEC, { ghost: true, quality: q });
    this.ghost.root.visible = false;
    scene.add(this.ghost.root);

    this.particles = new Particles(scene, this.ground, q);
    this.ground.onEjecta = (e) => this.particles.spawn(e);
    this.particles.vehicle = this.physics.state;

    this.cameraRig = new CameraRig(renderer.domElement, this.ground);
    this.input = new Input(window);
    this.input.onAction = (a) => this.action(a);
    this.hud = new Hud(container);
    this.hud.onAction = (a) => this.action(a);
    this.hud.onQuality = (level) => void this.setQuality(level);
    this.hud.onTimeOfDay = (hours) => this.lighting.setTimeOfDay(hours, false);
    this.hud.qualityLevel = q.level;
    this.input.vehicle = this.physics.state;
    this.audio = new AudioEngine();
    if (this.params.test) this.audio.setMuted(true);

    this.trackStore = new TrackStore();
    this.lapTimer = new LapTimer();
    this.hud.link({ camera: this.cameraRig.camera, lapTimer: this.lapTimer, vehicle: this.physics.state, ghost: this.ghost.root });
    this.gateMarkers = new GateMarkers(scene, this.ground);
    this.editor = new TrackEditor(container, this.ground, this.trackStore);
    this.editor.onTrackChanged = (t) => {
      const switched = (t?.id ?? null) !== (this.lapTimer.track?.id ?? null);
      this.setTrack(t);
      // a newly chosen track, or an explicit "Race this track" (also of the active one): car onto the start line.
      // Plain edits of the active track leave the car where it is.
      if (t && (switched || this.activating)) {
        const sp = this.startPoseFor(t);
        this.placeCar(sp.x, sp.z, sp.yaw);
        this.lapTimer.restart();
      }
    };
    // TrackEditor reports activations and edits through the same callback; mark the explicit ones
    const activate = this.editor.activate.bind(this.editor);
    this.editor.activate = (closeAfter?: boolean): boolean => {
      this.activating = true;
      try {
        return activate(closeAfter);
      } finally {
        this.activating = false;
      }
    };
    this.editor.onOpenChange = (open) => {
      this.input.enabled = !open;
    };
    const activeId = this.trackStore.activeId;
    this.setTrack(activeId ? this.trackStore.get(activeId) : null);

    const s = this.physics.state;
    this.renderState = {
      ...s,
      position: s.position.clone(),
      quaternion: s.quaternion.clone(),
    };

    // spawn: ?spawn= or the active track's start
    const sp = this.params.spawn;
    const start = sp ? { x: sp[0], z: sp[1], yaw: sp[2] } : this.startPoseFor(this.lapTimer.track);
    this.physics.reset(start.x, start.z, start.yaw);
    this.syncRenderState(1);

    // initial look
    this.lighting.setTimeOfDay(this.parseTime(this.params.time ?? 'day'), true);
    // headlights switch on automatically at dusk (blue hour is already dark under the trees) and off after dawn.
    // Edge-triggered, so a player who switches them by hand (L) keeps their choice until the next dusk / dawn.
    let lastNight = this.lighting.night;
    this.car.setHeadlights(lastNight > HEADLIGHTS_ON_NIGHT);
    bus.on('nightChanged', ({ night }) => {
      if (night > HEADLIGHTS_ON_NIGHT && lastNight <= HEADLIGHTS_ON_NIGHT && !this.car.headlightsOn) this.car.setHeadlights(true);
      if (night < HEADLIGHTS_OFF_NIGHT && lastNight >= HEADLIGHTS_OFF_NIGHT && this.car.headlightsOn) this.car.setHeadlights(false);
      lastNight = night;
    });
    if (this.params.cam) this.cameraRig.setMode(this.params.cam);
    if (this.params.view !== null) this.cameraRig.view = this.params.view;
    this.autopilot.targetSpeed = this.params.apSpeed;
    this.autopilot.steerLimit = (v) => this.physics.steerLimit(v);
    this.autopilot.surfaceMu = (x, z) => this.ground.sampleComposition(x, z, _surf).mu;
    this.autopilot.respawn = (x, z, yaw) => this.physics.reset(x, z, yaw);
    this.autopilot.halfTrack = DEFAULT_SPEC.track / 2;
    if (this.params.autopilot) this.autopilot.setMode(this.params.autopilot, this.lapTimer.track);
    this.hud.setVisible(this.params.hud);
    this.paused = this.params.pause;

    window.addEventListener('resize', () => this.resize());
    this.resize();
    renderer.domElement.addEventListener('webglcontextlost', (e) => this.onContextLost(e));
    renderer.domElement.addEventListener('webglcontextrestored', () => this.onContextRestored());
    const unlock = () => this.audio.unlock();
    window.addEventListener('keydown', unlock);
    window.addEventListener('pointerdown', unlock);

    if (this.params.warp > 0) this.simulate(this.params.warp);
    if (this.params.editor) this.editor.open();
    if (!this.params.nosave) this.persistence.startAutoSave(20);

    // settle camera
    for (let i = 0; i < 30; i++) this.cameraRig.update(1 / 30, this.renderState, this.car);

    console.log(`[game] init ${(performance.now() - t0).toFixed(0)} ms, quality=${q.level}`);
    this.lastFrame = performance.now();
    renderer.setAnimationLoop((t) => this.frame(t));
    this.ready = true;
  }

  // ---- simulation ------------------------------------------------------------------------------

  private tick(): void {
    const auto = this.autopilot.mode !== 'off';
    if (auto && !this.params.test) {
      // any driver input takes over from the autopilot
      const c = this.input.control;
      if (Math.abs(c.throttle) > 0.1 || Math.abs(c.steer) > 0.3) this.autopilot.setMode('off');
    }
    const ctl = this.autopilot.mode !== 'off' ? this.autopilot.drive(this.physics.state, this.apControl, TICK_DT) : this.input.control;
    this.physics.step(TICK_DT, ctl);
    this.ground.tick(TICK_DT);
    this.lapTimer.tick(TICK_DT, this.physics.prevPosition, this.physics.state.position, this.physics.state.quaternion);
    this.time += TICK_DT;
  }

  /** Run `seconds` of simulation instantly (used by ?warp= and tests). */
  simulate(seconds: number): void {
    const n = Math.round(seconds / TICK_DT);
    const cam = this.cameraRig.camera;
    for (let i = 0; i < n; i++) {
      this.tick();
      if (i % 4 === 3) this.particles.update(TICK_DT * 4, cam, this.lighting.night);
    }
    for (let i = 0; i < 120; i++) this.particles.update(1 / 60, cam, this.lighting.night);
    this.syncRenderState(1);
  }

  private syncRenderState(alpha: number): void {
    const s = this.physics.state;
    const r = this.renderState;
    const pos = r.position;
    const quat = r.quaternion;
    Object.assign(r, s);
    r.position = pos;
    r.quaternion = quat;
    r.position.lerpVectors(this.physics.prevPosition, s.position, alpha);
    r.quaternion.slerpQuaternions(this.physics.prevQuaternion, s.quaternion, alpha);
  }

  private frame(now: number): void {
    const raw = (now - this.lastFrame) / 1000;
    this.lastFrame = now;
    const dt = Math.min(Math.max(raw, 0), 0.1);
    if (raw > 0) {
      this.fps += (1 / Math.max(raw, 1e-3) - this.fps) * 0.05;
      this.frameMs += (raw * 1000 - this.frameMs) * 0.05;
    }
    const cam = this.cameraRig.camera;
    const night = this.lighting.night;
    // moving the window between a retina and a normal display (or some zoom changes) changes devicePixelRatio
    // without a resize event
    if ((window.devicePixelRatio || 1) !== this.dpr) this.resize();

    // The track planner covers the whole screen: the game is frozen behind it (no lap clock running, no driving) and,
    // after a couple of frames for its translucent backdrop, the 3D scene is not drawn at all.
    const planning = this.editor.isOpen;
    this.plannerFrames = planning ? this.plannerFrames + 1 : 0;
    if (planning && this.plannerFrames > 2) {
      this.input.poll(dt);
      this.updatePlanner(dt);
      this.audio.update(dt, this.physics.state, cam, true);
      this.updateHud(dt, night);
      return;
    }
    const frozen = this.paused || planning;

    // warm-up frame (see prewarmLightStates): extra, still dark lights are on for the whole frame (every render in
    // it, e.g. the puddle reflection, then sees the same light state)
    const warm = this.warmStates.length > 0 ? this.warmStates.pop()! : 0;
    if (warm) this.beginWarmFrame(warm);

    this.input.poll(dt);
    if (!frozen) {
      this.acc += dt;
      let n = 0;
      while (this.acc >= TICK_DT && n < 12) {
        this.tick();
        this.acc -= TICK_DT;
        n++;
      }
      if (n >= 12) this.acc = 0;
    }
    this.syncRenderState(frozen ? 1 : this.acc / TICK_DT);
    const rs = this.renderState;
    const pdt = frozen ? 0 : dt;
    this.updateDriverHints(pdt);

    this.particles.update(pdt, cam, night);
    this.groundTex.sync();
    this.car.update(pdt, rs, night);
    const gp = this.lapTimer.ghostPose(frozen ? 1 : this.acc / TICK_DT);
    this.ghost.root.visible = !!gp;
    if (gp) {
      this.ghost.root.position.set(gp.x, gp.y, gp.z);
      this.ghost.root.quaternion.set(gp.qx, gp.qy, gp.qz, gp.qw);
    }
    this.cameraRig.update(dt, rs, this.car);
    this.terrain.update(cam);
    this.grass.update(pdt, cam, this.time, night, rs);
    this.garden.update(pdt, this.time, night, cam, rs);
    this.lighting.update(dt, rs.position, cam);
    this.gateMarkers.update(dt, this.lapTimer.state, night, this.time, rs);
    if (planning) this.updatePlanner(dt);
    this.audio.update(dt, this.physics.state, cam, frozen);
    this.updateHud(dt, night);
    this.applyLightVisibility(night);
    this.pipeline.render(cam, dt, night);
    if (warm) this.setLightState(this.lampsVisible, this.carLightsVisible);
    if (!this.prewarmed) {
      this.prewarmed = true;
      void this.prewarmLightStates();
    }
  }

  private updatePlanner(dt: number): void {
    const rs = this.renderState;
    _fwd.set(0, 0, -1).applyQuaternion(rs.quaternion);
    this.editor.setCar(rs.position.x, rs.position.z, Math.atan2(-_fwd.x, -_fwd.z));
    this.editor.update(dt);
  }

  private updateHud(dt: number, night: number): void {
    const hd = this.hudData;
    hd.speed = this.renderState.forwardSpeed;
    hd.cameraLabel = this.cameraRig.label;
    hd.lap = this.lapTimer.track ? this.lapTimer.state : null;
    hd.fps = this.fps;
    hd.night = night;
    hd.paused = this.paused;
    hd.headlights = this.car.headlightsOn;
    hd.muted = this.audio.muted;
    this.hud.update(dt, hd);
  }

  /**
   * A player who has rolled the car (or is stuck spinning the wheels) gets told how to put it back on its wheels.
   * Not while the autopilot drives: it recovers by itself.
   */
  private updateDriverHints(dt: number): void {
    if (dt <= 0) return;
    const p = this.physics;
    const s = p.state;
    const driving = this.autopilot.mode === 'off';
    const upside = driving && p.upsideDown;
    const stuck = driving && !upside && Math.abs(s.forwardSpeed) < 0.2 && Math.abs(this.input.control.throttle) > 0.5;
    this.upsideT = upside ? this.upsideT + dt : 0;
    this.stuckT = stuck ? this.stuckT + dt : Math.max(0, this.stuckT - 2 * dt);
    this.hintCooldown = Math.max(0, this.hintCooldown - dt);
    if (this.hintCooldown > 0) return;
    const key = this.input.device === 'gamepad' ? 'B' : 'R';
    if (this.upsideT > 1.5) {
      bus.emit('notify', { text: `Upside down? Press ${key} to flip the car back`, kind: 'warn', duration: 3.5 });
      this.hintCooldown = 8;
    } else if (this.stuckT > 2.5) {
      bus.emit('notify', { text: `Stuck? Press ${key} to put the car back on its wheels`, kind: 'info', duration: 3 });
      this.hintCooldown = 12;
    }
  }

  // ---- light visibility ----------------------------------------------------------------------
  //
  // Every light costs shading time in every lit material even at intensity 0 (the grass alone pays several ms).
  // So lamp lights exist only at night and the car's lights only while they are on. Toggling `visible` changes the
  // renderer's light state, which would recompile every program; prewarmLightStates() compiles all four light
  // combinations right after startup (asynchronously, then a few warm-up frames), so later toggles just switch to
  // cached programs. Lamp lights are hidden only once their fade-out has finished (no pop of the pools at dawn).

  private applyLightVisibility(night: number): void {
    let lamps = night > 0.02;
    if (!lamps && this.lampsVisible) {
      // the lamps fade out over a second or two: hide their lights only once the pools have actually gone dark
      for (const l of this.garden.lampLights) {
        if (l.intensity >= 0.01) {
          lamps = true;
          break;
        }
      }
    }
    if (lamps !== this.lampsVisible) {
      for (const l of this.garden.lampLights) l.visible = lamps;
      this.lampsVisible = lamps;
    }
    const carOn = this.car.lightsActive;
    if (carOn !== this.carLightsVisible) {
      for (const l of this.car.lights) l.visible = carOn;
      this.carLightsVisible = carOn;
    }
  }

  private setLightState(lamps: boolean, carOn: boolean): void {
    for (const l of this.garden.lampLights) l.visible = lamps;
    for (const l of this.car.lights) l.visible = carOn;
  }

  /**
   * Switch on the extra lights of a warm-up state for this frame and redraw their shadow maps. Shadow depth programs
   * are keyed on the scene's light counts too, and three.js renders the shadow maps before it sets up the frame's
   * lights, so a shadow pass sees the light state of the previous render: each state is held for two frames.
   */
  private beginWarmFrame(state: number): void {
    const lamps = this.lampsVisible || (state & 1) !== 0;
    const carOn = this.carLightsVisible || (state & 2) !== 0;
    if (lamps === this.lampsVisible && carOn === this.carLightsVisible) return;
    this.setLightState(lamps, carOn);
    if (lamps) for (const l of this.garden.lampLights) requestShadow(l);
    if (carOn) for (const l of this.car.lights) requestShadow(l);
  }

  /**
   * Compile the programs for all lamp/car light combinations so day/night and headlight toggles never hitch.
   * The scene is drawn into the pipeline's HDR target, and three.js keys programs on the output target (a render
   * target means linear output and no tone mapping, the screen means sRGB + AgX), so the compile must run with a
   * render target bound or none of the prewarmed programs would ever be used. compile() reads the bound target and
   * the light state synchronously, so both are restored right after the call.
   *
   * compile() cannot reach what is only built on the first real draw: the shadow depth programs (keyed on the light
   * counts too) and the driver's per-pipeline state. So once the programs are ready, each combination that adds
   * lights is drawn for real (two frames each, see beginWarmFrame). Hidden lights are dark then (lamps by day, car
   * lights while off), so the warm-up frames look exactly like normal ones. Lights are only ever added for a warm-up
   * frame, never removed, so a start at night (everything lit) skips them.
   */
  private async prewarmLightStates(): Promise<void> {
    const r = this.pipeline.renderer;
    const scene = this.pipeline.scene;
    const cam = this.cameraRig.camera;
    const t0 = performance.now();
    const p0 = r.info.programs?.length ?? 0;
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: true, stencilBuffer: false });
    const cur: [boolean, boolean] = [this.lampsVisible, this.carLightsVisible];
    const combos: Array<[boolean, boolean]> = [[false, false], [true, false], [false, true], [true, true]];
    try {
      for (const [a, b] of combos) {
        if (a === cur[0] && b === cur[1]) continue;
        const prevTarget = r.getRenderTarget();
        let p: Promise<unknown>;
        this.setLightState(a, b);
        r.setRenderTarget(target);
        try {
          p = r.compileAsync(scene, cam);
        } finally {
          r.setRenderTarget(prevTarget);
          this.setLightState(this.lampsVisible, this.carLightsVisible);
        }
        await p;
      }
      // queue the warm-up frames, two per state (popped from the end: car lights, lamps, then both)
      this.warmStates.push(3, 3, 1, 1, 2, 2);
    } catch (e) {
      console.warn('[game] prewarm failed', e);
    } finally {
      target.dispose();
    }
    if (this.params.debug) {
      const n = (r.info.programs?.length ?? 0) - p0;
      console.log(`[game] light states prewarmed in ${(performance.now() - t0).toFixed(0)} ms (${n} programs)`);
    }
  }

  // ---- actions ---------------------------------------------------------------------------------

  action(a: GameAction): void {
    switch (a) {
      case 'camera':
        this.cameraRig.next();
        bus.emit('cameraMode', { mode: this.cameraRig.mode, label: this.cameraRig.label });
        break;
      case 'view':
        if (this.cameraRig.mode === 'standing') this.cameraRig.view++;
        else this.cameraRig.setMode('standing');
        bus.emit('cameraMode', { mode: this.cameraRig.mode, label: this.cameraRig.label });
        break;
      case 'reset':
        this.respawn();
        break;
      case 'dayNight':
        this.lighting.toggleDayNight();
        break;
      case 'map':
        this.editor.toggle();
        break;
      case 'headlights':
        this.car.setHeadlights(!this.car.headlightsOn);
        break;
      case 'pause':
        this.paused = !this.paused;
        break;
      case 'help':
        this.hud.toggleHelp();
        break;
      case 'mute':
        this.audio.setMuted(!this.audio.muted);
        break;
      case 'resetGarden':
        this.ground.reset();
        void this.persistence.clear();
        bus.emit('groundReset', {});
        bus.emit('notify', { text: 'Garden restored', kind: 'info' });
        break;
      case 'restartLap':
        this.restartLap();
        break;
    }
  }

  /**
   * Put the car back on its wheels where it is (or at spawn if outside the garden). The running lap is abandoned
   * (LapTimer restarts on every car reset), so say so instead of silently dropping it.
   */
  respawn(): void {
    const s = this.physics.state;
    const lapRunning = !!this.lapTimer.track && this.lapTimer.state.running;
    _fwd.set(0, 0, -1).applyQuaternion(s.quaternion);
    const yaw = Math.atan2(-_fwd.x, -_fwd.z);
    // flip back onto the wheels where it lies; the running lap continues (LapTimer ignores in-place resets)
    this.physics.reset(s.position.x, s.position.z, Number.isFinite(yaw) ? yaw : SPAWN.yaw, true);
    this.upsideT = this.stuckT = 0;
    if (lapRunning) bus.emit('notify', { text: 'Back on its wheels — lap continues', kind: 'info' });
  }

  /** T: back to the start line of the active track for a fresh lap (only the clock is reset without a track). */
  restartLap(): void {
    const t = this.lapTimer.track;
    if (t && t.gates.length > 0) {
      const sp = this.startPoseFor(t);
      this.placeCar(sp.x, sp.z, sp.yaw);
    }
    this.lapTimer.restart();
    bus.emit('lap', { type: 'reset', gate: 0, time: 0 });
  }

  /**
   * Where a lap of `t` starts. The authored SPAWN is the designed start of the built-in tracks (a run-up on the
   * dirt patch), so it is used whenever it faces the same way as the track's start pose and driving straight on
   * from it crosses the start gate within 8 m; otherwise the car goes just behind gate 0, facing through it.
   */
  startPoseFor(t: TrackDef | null): { x: number; z: number; yaw: number } {
    const sp = t ? startPose(t) : null;
    if (!t || !sp) return SPAWN;
    const fx = -Math.sin(SPAWN.yaw);
    const fz = -Math.cos(SPAWN.yaw);
    const same = fx * -Math.sin(sp.yaw) + fz * -Math.cos(sp.yaw) > 0.7;
    const g = t.gates[0];
    if (same && segmentsCross(SPAWN.x, SPAWN.z, SPAWN.x + fx * 8, SPAWN.z + fz * 8, g.a.x, g.a.z, g.b.x, g.b.z)) return SPAWN;
    return sp;
  }

  /** Teleport the car (at rest) and bring the camera along without a swoop across the garden. */
  private placeCar(x: number, z: number, yaw: number): void {
    this.physics.reset(x, z, yaw);
    this.syncRenderState(1);
    this.upsideT = this.stuckT = 0;
    for (let i = 0; i < 30; i++) this.cameraRig.update(1 / 30, this.renderState, this.car);
  }

  setTrack(t: TrackDef | null): void {
    this.lapTimer.setTrack(t);
    this.gateMarkers.setTrack(t);
    this.trackStore.activeId = t?.id ?? null;
    if (this.autopilot.mode === 'track') this.autopilot.setMode('track', t);
    bus.emit('trackChanged', { id: t?.id ?? null });
  }

  /** Store the quality level and reload; the garden is saved first so no ruts are lost. */
  async setQuality(level: QualityLevel): Promise<void> {
    try {
      localStorage.setItem(QUALITY_KEY, level);
    } catch {
      /* ignore */
    }
    await this.reloadPage('Saving the garden…');
  }

  /**
   * Reload the page after flushing the ground save (the pagehide save cannot finish during an unload). The game is
   * frozen meanwhile so nothing changes after the snapshot; a save that hangs is given up after a few seconds.
   */
  private async reloadPage(message: string): Promise<void> {
    if (this.reloading) return;
    this.reloading = true;
    this.paused = true;
    if (!this.params.nosave) {
      bus.emit('notify', { text: message, kind: 'info', duration: 6 });
      this.persistence.stopAutoSave();
      try {
        await Promise.race([this.persistence.save(true), new Promise((res) => setTimeout(res, 5000))]);
      } catch (e) {
        console.warn('[game] save before reload failed', e);
      }
    }
    location.reload();
  }

  // ---- WebGL context loss ----------------------------------------------------------------------------
  //
  // After a GPU reset three.js restores the context, but the procedurally baked render targets (sky / env cubes, PMREM,
  // garden texture bakes, terrain detail) and the manual ground uploads are gone. Rebuilding all of them in place is
  // not worth it: the CPU state (ground, car) is intact, so save the garden and reload once the GPU is back.

  private onContextLost(e: Event): void {
    e.preventDefault(); // allow the browser to restore the context
    if (this.contextLost) return;
    this.contextLost = true;
    this.paused = true;
    bus.emit('notify', { text: 'Graphics reset — restoring…', kind: 'warn', duration: 8 });
    if (!this.params.nosave) {
      this.persistence.stopAutoSave();
      this.pendingSave = this.persistence.save(true).catch(() => undefined);
    }
    // a context that never comes back: reload anyway
    this.contextTimer = window.setTimeout(() => void this.onContextRestored(), 6000);
  }

  private async onContextRestored(): Promise<void> {
    if (this.contextTimer !== null) clearTimeout(this.contextTimer);
    this.contextTimer = null;
    if (this.pendingSave) await Promise.race([this.pendingSave, new Promise((res) => setTimeout(res, 5000))]);
    this.pendingSave = null;
    this.reloading = true;
    location.reload();
  }

  private parseTime(t: string): number {
    if (t === 'day') return 13;
    if (t === 'morning') return 8.5;
    if (t === 'dusk') return 19.6;
    if (t === 'night') return 23;
    const h = parseFloat(t);
    return Number.isFinite(h) ? h : 13;
  }

  private resize(): void {
    this.dpr = window.devicePixelRatio || 1;
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.pipeline.setSize(w, h);
    this.cameraRig.resize(w / h);
  }

  // ---- test hooks (window.__game) ----------------------------------------------------------------

  /** Apply URL-style params at runtime, e.g. "cam=cockpit&time=night&warp=10". */
  applyParams(str: string): void {
    const q = new URLSearchParams(str);
    const p = parseParams(str);
    if (p.cam) this.cameraRig.setMode(p.cam);
    if (p.view !== null) this.cameraRig.view = p.view;
    if (p.time) this.lighting.setTimeOfDay(this.parseTime(p.time), true);
    if (q.has('apSpeed')) this.autopilot.targetSpeed = p.apSpeed;
    if (p.autopilot) this.autopilot.setMode(p.autopilot, this.lapTimer.track);
    if (p.spawn) this.physics.reset(p.spawn[0], p.spawn[1], p.spawn[2]);
    if (q.has('hud')) this.hud.setVisible(p.hud);
    if (q.has('pause')) this.paused = p.pause;
    if (q.has('editor')) {
      if (p.editor) this.editor.open();
      else this.editor.close();
    }
    if (p.warp > 0) this.simulate(p.warp);
    for (let i = 0; i < 30; i++) this.cameraRig.update(1 / 30, this.renderState, this.car);
  }

  stats(): Record<string, unknown> {
    const info = this.pipeline.renderer.info;
    const s = this.physics.state;
    return {
      fps: Math.round(this.fps * 10) / 10,
      frameMs: Math.round(this.frameMs * 100) / 100,
      drawCalls: info.render.calls,
      triangles: info.render.triangles,
      textures: info.memory.textures,
      geometries: info.memory.geometries,
      programs: info.programs?.length ?? 0,
      particles: this.particles.count,
      time: Math.round(this.time * 100) / 100,
      pos: [s.position.x, s.position.y, s.position.z].map((v) => Math.round(v * 1000) / 1000),
      speed: Math.round(s.forwardSpeed * 100) / 100,
      airborne: s.airborne,
      lap: { ...this.lapTimer.state },
      night: this.lighting.night,
      camera: this.cameraRig.mode,
    };
  }
}

const _fwd = new THREE.Vector3();
const _surf = makeSurfaceSample();

/** True when segment p0-p1 crosses segment q0-q1 (2D, x/z). */
function segmentsCross(
  p0x: number, p0z: number, p1x: number, p1z: number, q0x: number, q0z: number, q1x: number, q1z: number,
): boolean {
  const rx = p1x - p0x, rz = p1z - p0z;
  const sx = q1x - q0x, sz = q1z - q0z;
  const den = rx * sz - rz * sx;
  if (Math.abs(den) < 1e-9) return false;
  const qx = q0x - p0x, qz = q0z - p0z;
  const t = (qx * sz - qz * sx) / den;
  const u = (qx * rz - qz * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

/** Ask for one redraw of a light's shadow map (if it casts one). */
function requestShadow(l: THREE.Light): void {
  const shadow = (l as THREE.Light & { shadow?: THREE.LightShadow }).shadow;
  if (l.castShadow && shadow) shadow.needsUpdate = true;
}
