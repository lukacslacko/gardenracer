// Orchestrates all modules: construction order, fixed-tick simulation, per-frame update order, actions,
// URL/test hooks. Owner: integrator. Module owners should not need to change this file; if they must, keep the
// change minimal and mention it in their report.
import * as THREE from 'three';
import { QUALITY_PRESETS, TICK_DT, type QualityLevel, type QualitySettings } from '../core/config';
import { downloadJSON } from '../core/download';
import { bus } from '../core/events';
import { parseParams, type GameParams } from '../core/params';
import { makeControlInput, makeSurfaceSample, type ControlInput, type TrackDef, type VehicleState } from '../core/types';
import { AudioEngine } from '../audio/AudioEngine';
import { Particles } from '../fx/Particles';
import { Grass } from '../ground/Grass';
import { GroundSim } from '../ground/GroundSim';
import { GroundTextures } from '../ground/GroundTextures';
import { TerrainRenderer } from '../ground/TerrainRenderer';
import { GroundPersistence } from '../persist/Persistence';
import { Lighting } from '../render/Lighting';
import { RenderPipeline } from '../render/RenderPipeline';
import { GroundMap } from '../track/GroundMap';
import { GateMarkers } from '../track/GateMarkers';
import { LapTimer } from '../track/LapTimer';
import { TrackEditor } from '../track/TrackEditor';
import { TrackStore } from '../track/TrackStore';
import { GardenDesigner } from '../designer/GardenDesigner';
import { startPose } from '../track/trackGeom';
import { Hud, type HudData } from '../ui/Hud';
import { saveSettings, settings, settingsMeta } from '../ui/settings';
import { CarModel } from '../vehicle/CarModel';
import { VehiclePhysics } from '../vehicle/VehiclePhysics';
import { DEFAULT_SPEC } from '../vehicle/VehicleSpec';
import { Cones } from '../world/Cones';
import { Garden } from '../world/Garden';
import { MAP_OBSTACLES, PUDDLES, SPAWN } from '../world/layout';
import { Autopilot } from './Autopilot';
import { Opponents } from './Opponents';
import { RaceRecorder } from './RaceRecorder';
import { CameraRig } from './CameraRig';
import { ProgramWatch, requestAllShadows, SceneExposure } from './gpuWarmup';
import { Input, type GameAction } from './Input';

const QUALITY_KEY = 'gardenracer.quality';
/** night factor (0 day .. 1 night) above which the headlights come on by themselves, and below which they go off */
const HEADLIGHTS_ON_NIGHT = 0.06;
const HEADLIGHTS_OFF_NIGHT = 0.02;
/**
 * R (put the car back on its wheels where it is) is a rescue, not a brake: it works only when the car is tilted
 * beyond RESCUE_TILT_COS (cos 60°) or on its roof, nearly at rest (< RESCUE_SPEED m/s), or stalled (has not moved
 * STALL_RADIUS m for RESCUE_STALL_S s: wedged, beached, rocking on a berm).
 */
const RESCUE_TILT_COS = 0.5;
const RESCUE_SPEED = 0.5;
const STALL_RADIUS = 0.4;
const RESCUE_STALL_S = 1;
/** while a lap runs, the righted car is held this long (the marshal's time: the clock keeps running) */
const MARSHAL_S = 0.7;
/** lamp / car light combinations [lamps, car lights] every program and pipeline is warmed for */
const LIGHT_COMBOS: ReadonlyArray<readonly [boolean, boolean]> = [[false, false], [true, false], [false, true], [true, true]];
/**
 * Order in which the warm-up draws the light combinations: every ordered pair of states (a toggle from any state to
 * any other, and a state held) appears as two consecutive draws. A frame's shadow passes still see the previous
 * frame's light counts (three.js renders shadow maps before it sets up the frame's lights), so the first frame after
 * a toggle needs the new state's shadow casters drawn with depth programs keyed on the OLD state's counts.
 */
const WARM_SEQUENCE: readonly number[] = [0, 0, 1, 1, 2, 2, 3, 3, 0, 2, 1, 3, 2, 0, 3, 1, 0];
const NIGHT_SEQUENCE: readonly number[] = [0, 1, 2, 3];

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
  /** traffic cones of a custom garden (knocked about by the cars; none in the back garden) */
  cones!: Cones;
  /** AI cars racing round the active track (Settings → Opponents) */
  opponents!: Opponents;
  cameraRig!: CameraRig;
  input!: Input;
  hud!: Hud;
  audio!: AudioEngine;
  trackStore!: TrackStore;
  lapTimer!: LapTimer;
  editor!: TrackEditor;
  designer!: GardenDesigner;
  gateMarkers!: GateMarkers;
  persistence!: GroundPersistence;
  readonly autopilot = new Autopilot();

  paused = false;
  /** simulation time (s) */
  time = 0;
  /** render-interpolated vehicle state (pose lerped between ticks; wheels shared with physics.state) */
  renderState!: VehicleState;

  private readonly recorder = new RaceRecorder();
  private acc = 0;
  private lampsVisible = true;
  private carLightsVisible = true;
  /** true while prewarmGpu() cycles the sky / lights (automatic headlights ignore those day/night changes) */
  private prewarming = false;
  /** ?debug=1: logs programs compiled after the warm-up */
  private programWatch: ProgramWatch | null = null;
  /** devicePixelRatio the pipeline was last sized for */
  private dpr = 1;
  /** frames since the track planner opened (0 = closed) */
  private plannerFrames = 0;
  /**
   * driver hints: time on its side / roof, time pushing forward / backward without moving (both decay slowly, so
   * "tried both ways" is remembered for a few seconds), and the pause before the next hint
   */
  private upsideT = 0;
  private stuckT = 0;
  private stuckRevT = 0;
  private hintCooldown = 0;
  private lastHint: 'tilted' | 'wedged' | 'blocked' | '' = '';
  private refuseCooldown = 0;
  /** stall detector for R: time the car has stayed within STALL_RADIUS of (stallX, stallZ) */
  private stallT = 0;
  private stallX = 0;
  private stallZ = 0;
  /** > 0 while the righted car is held (marshal), see respawn() */
  private marshalT = 0;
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

    // physics gets its own spec copy: the driver's car setup retunes motor and steering values in place
    this.physics = new VehiclePhysics(this.ground, structuredClone(DEFAULT_SPEC));
    this.applyCarSetup();
    this.car = new CarModel(DEFAULT_SPEC, { quality: q });
    scene.add(this.car.root);
    this.ghost = new CarModel(DEFAULT_SPEC, { ghost: true, quality: q });
    this.ghost.root.visible = false;
    scene.add(this.ghost.root);

    this.opponents = new Opponents(scene, this.ground, q, this.physics);
    this.opponents.configure(settings.opponents, settings.aiSkill, settings.aiCar, settings);
    this.cones = new Cones(scene, this.ground, () => this.opponents.cars);
    this.particles = new Particles(scene, this.ground, q);
    this.ground.onEjecta = (e) => this.particles.spawn(e);
    this.ground.onWheelSweep = (c, s) => this.particles.wheelDust(c, s);
    this.particles.vehicle = this.physics.state;

    this.cameraRig = new CameraRig(renderer.domElement, this.ground);
    this.input = new Input(window);
    this.input.onAction = (a) => this.action(a);
    this.hud = new Hud(container, this.ground);
    this.hud.onAction = (a) => this.action(a);
    this.hud.onQuality = (level) => void this.setQuality(level);
    this.hud.onTimeOfDay = (hours) => this.lighting.setTimeOfDay(hours, false);
    this.hud.qualityLevel = q.level;
    this.input.vehicle = this.physics.state;
    this.audio = new AudioEngine();
    this.audio.setMuted(this.params.test || !settings.sound);

    this.trackStore = new TrackStore();
    this.lapTimer = new LapTimer();
    this.hud.link({
      camera: this.cameraRig.camera, lapTimer: this.lapTimer, vehicle: this.physics.state,
      rivals: this.opponents.raceStates, ghost: this.ghost.root,
    });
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
        this.opponents.regroup();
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
    this.editor.onOpenChange = () => this.syncInputEnabled();
    // garden designer (G): edit the terrain and scenery; playing one reloads the page with it
    this.designer = new GardenDesigner(container);
    this.designer.onOpenChange = () => this.syncInputEnabled();
    this.designer.onPlay = (gardenId, editTrack, trackId) => {
      if (trackId) TrackStore.selectForGarden(gardenId, trackId);
      this.reloadWithGarden(editTrack);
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
    this.opponents.regroup();
    this.syncRenderState(1);

    // initial look
    const startHours = this.parseTime(this.params.time ?? 'day');
    this.lighting.setTimeOfDay(startHours, true);
    // headlights switch on automatically at dusk (blue hour is already dark under the trees) and off after dawn.
    // Edge-triggered, so a player who switches them by hand (L) keeps their choice until the next dusk / dawn.
    let lastNight = this.lighting.night;
    this.car.setHeadlights(lastNight > HEADLIGHTS_ON_NIGHT);
    bus.on('nightChanged', ({ night }) => {
      if (this.prewarming) return; // the warm-up's day / night is not the player's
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
    if (this.params.editor) {
      this.editor.open();
      // A designer handoff is a one-time request. Ordinary reloads should start the game.
      const url = new URL(location.href);
      if (url.searchParams.get('editor') === 'design') {
        if (!this.editor.editingTrack) this.editor.newTrack();
        url.searchParams.delete('editor');
        try {
          history.replaceState(history.state, '', url);
        } catch {
          // Some browsers prevent an offline file from changing its query string.
        }
      }
    }
    if (!this.params.nosave) this.persistence.startAutoSave(20);

    // settle camera
    for (let i = 0; i < 30; i++) this.cameraRig.update(1 / 30, this.renderState, this.car);

    const tw = performance.now();
    this.prewarming = true;
    try {
      await this.prewarmGpu(startHours);
    } catch (e) {
      console.warn('[game] GPU warm-up failed', e);
    } finally {
      this.prewarming = false;
    }
    if (this.params.debug) this.programWatch = new ProgramWatch(renderer);
    console.log(`[game] init ${(performance.now() - t0).toFixed(0)} ms (GPU warm-up ${(performance.now() - tw).toFixed(0)} ms), quality=${q.level}`);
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
    let ctl: ControlInput | null = null;
    if (this.marshalT > 0) {
      // the marshal is putting the car back on its wheels: it stays where it is while the lap clock runs on
      this.marshalT -= TICK_DT;
    } else {
      ctl = this.autopilot.mode !== 'off' ? this.autopilot.drive(this.physics.state, this.apControl, TICK_DT) : this.input.control;
      this.physics.step(TICK_DT, ctl);
    }
    this.opponents.step(TICK_DT);
    this.opponents.contacts(TICK_DT);
    this.cones.step(TICK_DT);
    this.ground.tick(TICK_DT);
    this.lapTimer.tick(TICK_DT, this.physics.prevPosition, this.physics.state.position, this.physics.state.quaternion);
    this.time += TICK_DT;
    this.recorder.tick(this, ctl);
    // stall detector (see canRight)
    const p = this.physics.state.position;
    const dx = p.x - this.stallX, dz = p.z - this.stallZ;
    if (dx * dx + dz * dz > STALL_RADIUS * STALL_RADIUS) {
      this.stallX = p.x;
      this.stallZ = p.z;
      this.stallT = 0;
    } else {
      this.stallT += TICK_DT;
    }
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
    const planning = this.editor.isOpen || this.designer.isOpen;
    this.plannerFrames = planning ? this.plannerFrames + 1 : 0;
    this.applyCarSetup();
    if (planning && this.plannerFrames > 2) {
      this.input.poll(dt);
      if (this.editor.isOpen) this.updatePlanner(dt);
      this.audio.update(dt, this.physics.state, cam, true);
      this.audio.updateOpponents(this.opponents.raceStates, dt, true);
      this.updateHud(dt, night);
      return;
    }
    const frozen = this.paused || planning;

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
    this.opponents.update(frozen ? 1 : this.acc / TICK_DT, pdt, night);
    this.cones.update(frozen ? 1 : this.acc / TICK_DT);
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
    this.audio.updateOpponents(this.opponents.raceStates, dt, frozen);
    this.updateHud(dt, night);
    this.applyLightVisibility(night);
    this.pipeline.render(cam, dt, night);
    this.programWatch?.check();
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
   * Hints for a player in trouble (not while the autopilot drives: it recovers by itself). On its side or roof: R.
   * Pushing into the fence / a trunk / the shed with the wheels digging: back out (R would only right the car where
   * it is, still facing the obstacle). Blocked both ways (wedged, beached): R.
   */
  private updateDriverHints(dt: number): void {
    if (dt <= 0) return;
    const s = this.physics.state;
    const driving = this.autopilot.mode === 'off' && this.marshalT <= 0;
    const tilted = driving && this.tilted();
    const slow = Math.abs(s.forwardSpeed) < 0.2;
    const thr = this.input.control.throttle;
    this.upsideT = tilted ? this.upsideT + dt : 0;
    const blockedFwd = driving && !tilted && slow && thr > 0.5;
    const blockedRev = driving && !tilted && slow && thr < -0.5;
    this.stuckT = blockedFwd ? Math.min(6, this.stuckT + dt) : Math.max(0, this.stuckT - 0.25 * dt);
    this.stuckRevT = blockedRev ? Math.min(6, this.stuckRevT + dt) : Math.max(0, this.stuckRevT - 0.25 * dt);
    this.hintCooldown = Math.max(0, this.hintCooldown - dt);
    this.refuseCooldown = Math.max(0, this.refuseCooldown - dt);
    // blocked both ways (wedged, beached): the follow-up to a "back out" hint comes at once
    const wedged = this.stuckT > 1.2 && this.stuckRevT > 1.2;
    if (this.hintCooldown > 0 && !(wedged && this.lastHint === 'blocked')) return;
    const pad = this.input.device === 'gamepad';
    const keyReset = pad ? 'B' : 'R';
    const restart = this.lapTimer.track && this.lapTimer.track.gates.length > 0 ? ` (or ${pad ? 'RB' : 'T'} to restart the lap)` : '';
    if (this.upsideT > 1.5) {
      const roof = this.upY() < 0;
      bus.emit('notify', {
        text: roof ? `Upside down? Press ${keyReset} to flip the car back` : `On its side? Press ${keyReset} to put the car back on its wheels`,
        kind: 'warn',
        duration: 3.5,
      });
      this.hintCooldown = 8;
      this.lastHint = 'tilted';
    } else if (wedged) {
      bus.emit('notify', { text: `Wedged? Press ${keyReset} to put the car back on its wheels`, kind: 'info', duration: 3.5 });
      this.hintCooldown = 10;
      this.lastHint = 'wedged';
      this.stuckT = this.stuckRevT = 0;
    } else if (this.stuckT > 2.5 || this.stuckRevT > 2.5) {
      const fwd = this.stuckT > 2.5;
      const how = fwd ? `back out with ${pad ? 'LT' : 'S'}` : `drive out with ${pad ? 'RT' : 'W'}`;
      bus.emit('notify', { text: `Blocked — ${how}${restart}`, kind: 'info', duration: 3.5 });
      this.hintCooldown = 10;
      this.lastHint = 'blocked';
    }
  }

  /** world-up component of the car's up axis (1 upright, 0 on its side, < 0 on its roof) */
  private upY(): number {
    const q = this.physics.state.quaternion;
    return 1 - 2 * (q.x * q.x + q.z * q.z);
  }

  /** on its roof or tilted beyond 60° */
  private tilted(): boolean {
    return this.physics.upsideDown || this.upY() < RESCUE_TILT_COS;
  }

  /**
   * May R right the car now? Only as a rescue: rolled or tilted, nearly at rest, or stalled. Never at speed on its
   * wheels, where an instant stop would be a free brake / spin-catcher.
   */
  canRight(): boolean {
    const s = this.physics.state;
    return this.tilted() || s.velocity.lengthSq() < RESCUE_SPEED * RESCUE_SPEED || this.stallT > RESCUE_STALL_S;
  }

  /** driving keys are ignored while a full-screen editor (track planner, garden designer) is open */
  private syncInputEnabled(): void {
    this.input.enabled = !this.editor.isOpen && !this.designer.isOpen;
  }

  /** Reload the page so the garden chosen in the designer (GardenStore.activeId) is built (drops URL overrides). */
  private reloadWithGarden(editTrack: boolean): void {
    try {
      void this.persistence.save();
    } catch {
      /* best effort */
    }
    const u = new URL(location.href);
    u.searchParams.delete('garden');
    u.searchParams.delete('demoGarden');
    if (editTrack) u.searchParams.set('editor', 'design');
    else u.searchParams.delete('editor');
    if (u.toString() === location.href) location.reload();
    else location.href = u.toString();
  }

  // ---- car setup (Settings → Car setup) ---------------------------------------------------------------

  private carSetupVersion = -1;

  private applyCarSetup(): void {
    if (this.carSetupVersion === settingsMeta.version) return;
    this.carSetupVersion = settingsMeta.version;
    this.physics.setTuning(settings.carTopSpeed, settings.carAccel, settings.carTurning, settings.carLock);
    // (the first call comes before the opponents exist: init configures them itself)
    this.opponents?.configure(settings.opponents, settings.aiSkill, settings.aiCar, settings);
  }

  // ---- light visibility ----------------------------------------------------------------------
  //
  // Every light costs shading time in every lit material even at intensity 0 (the grass alone pays several ms).
  // So lamp lights exist only at night and the car's lights only while they are on. Toggling `visible` changes the
  // renderer's light state, which would recompile every program; prewarmGpu() builds all four light combinations
  // (programs, shadow-depth programs, driver pipeline states, by day and by night) behind the loading screen, so
  // later toggles just switch to cached state. Lamp lights are hidden only once their fade-out has finished (no pop
  // of the pools at dawn).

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
   * Build everything the GPU driver would otherwise build on first use, so day/night and headlight toggles, the first
   * sunrise, the first look at the puddle and the first dirt at night never stall a frame. Runs once in init(),
   * before `ready`, behind the loading screen (nothing of it is ever presented: the last draw is a normal frame).
   *
   * 1. Programs, for all four lamp/car light combinations, compiled in parallel (compileAsync /
   *    KHR_parallel_shader_compile). The scene is drawn into the pipeline's HDR target, and three.js keys programs
   *    on the output target (a render target means linear output and no tone mapping, the screen sRGB + AgX), so the
   *    compile runs with a render target bound. compile() reads the bound target and the light state synchronously.
   * 2. Real draws, which build what compile() cannot reach: the shadow-depth programs (keyed on the light counts
   *    too, built inside the shadow pass), the driver's pipeline state per program and target format (the 4x MSAA
   *    scene target, the puddle's reflection target, the depth-only shadow maps), and texture uploads. With
   *    SceneExposure every renderable is drawn whatever the camera sees (culling off, hidden objects and empty
   *    particle pools included), by day (sun) through the light combinations in WARM_SEQUENCE order (lights added
   *    AND removed, every toggle from every state, so a start at night is covered too) and by night (moon) through
   *    each combination once, with every shadow map redrawn each time. Per state the puddle reflection is rendered
   *    from a camera looking at the puddle, and by day one frame looks into the sun (the crepuscular-ray passes only
   *    run when the sun is in view). The internal resolution is dropped meanwhile: pipeline state does not depend on
   *    the target size.
   */
  private async prewarmGpu(startHours: number): Promise<void> {
    const r = this.pipeline.renderer;
    const scene = this.pipeline.scene;
    const rig = this.cameraRig.camera;
    const t0 = performance.now();
    const p0 = r.info.programs?.length ?? 0;

    // 1. programs (asynchronous: the game is not running yet)
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: true, stencilBuffer: false });
    const pending: Promise<unknown>[] = [];
    const prevTarget = r.getRenderTarget();
    try {
      for (const [lamps, carOn] of LIGHT_COMBOS) {
        this.setLightState(lamps, carOn);
        r.setRenderTarget(target);
        pending.push(r.compileAsync(scene, rig));
      }
    } finally {
      r.setRenderTarget(prevTarget);
      this.setLightState(this.lampsVisible, this.carLightsVisible);
    }
    try {
      await Promise.all(pending);
    } finally {
      target.dispose();
    }
    const t1 = performance.now();

    // 2. draws (synchronous: nothing is presented until the final, normal frame)
    const cam = new THREE.PerspectiveCamera(rig.fov, rig.aspect, rig.near, rig.far);
    const puddleCam = cam.clone();
    const exposure = new SceneExposure();
    const scale0 = this.pipeline.renderScale;
    this.pipeline.setRenderScale(0.25);
    exposure.expose(scene);
    try {
      for (const nightSky of [false, true]) {
        this.lighting.setTimeOfDay(nightSky ? 23 : 13, true);
        const night = this.lighting.night;
        const reflected = [false, false, false, false];
        cam.position.set(0, 9, 14);
        cam.lookAt(0, 0, 0);
        // (programs and pipelines do not depend on the sky: by night each state once is enough)
        for (const idx of nightSky ? NIGHT_SEQUENCE : WARM_SEQUENCE) {
          const [lamps, carOn] = LIGHT_COMBOS[idx];
          this.setLightState(lamps, carOn);
          requestAllShadows(scene);
          this.pipeline.render(cam, 0, night);
          if (reflected[idx]) continue;
          reflected[idx] = true;
          // the puddle reflection: its own target (no MSAA), rendered only while the puddle is in view
          for (const p of PUDDLES) {
            puddleCam.position.set(p.x + 0.6, p.level + 1.6, p.z + 2.2);
            puddleCam.lookAt(p.x, p.level, p.z);
            puddleCam.updateMatrixWorld();
            this.garden.update(0, this.time, night, puddleCam, this.renderState);
          }
        }
        if (!nightSky) {
          // look into the sun once: the shaft passes compile and get their pipelines
          cam.position.set(0, 1.5, 0);
          _fwd.copy(this.lighting.lightDirection);
          cam.lookAt(_fwd.x, 1.5 + _fwd.y, _fwd.z);
          this.pipeline.render(cam, 0, night);
        }
      }
    } finally {
      exposure.restore();
      this.pipeline.setRenderScale(scale0);
      this.setLightState(this.lampsVisible, this.carLightsVisible);
      // the shadow maps saw the exposed scene: redraw them as it really is
      requestAllShadows(scene);
      this.prewarming = false; // (the restored start time may switch the headlights as usual: no edge, no change)
      this.lighting.setTimeOfDay(startHours, true);
    }
    // a normal frame (also resets the shaft fade and the puddle reflection for the real camera)
    const rs = this.renderState;
    this.lighting.update(0, rs.position, rig);
    this.garden.update(0, this.time, this.lighting.night, rig, rs);
    this.particles.update(0, rig, this.lighting.night); // (its environment probe has a scene and program of its own)
    this.applyLightVisibility(this.lighting.night);
    this.pipeline.render(rig, 0, this.lighting.night);
    if (this.params.debug) {
      const n = (r.info.programs?.length ?? 0) - p0;
      console.log(`[game] GPU warm-up: programs ${(t1 - t0).toFixed(0)} ms, draws ${(performance.now() - t1).toFixed(0)} ms (${n} new programs)`);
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
        if (this.designer.isOpen) break;
        this.editor.toggle();
        break;
      case 'garden':
        if (this.editor.isOpen) break;
        this.designer.toggle();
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
        if (!this.audio.muted) this.audio.unlock();
        if (!this.params.test) {
          settings.sound = !this.audio.muted;
          saveSettings();
        }
        break;
      case 'exportRace': {
        if (!this.recorder.hasSamples) this.recorder.tick(this, this.input.control);
        const data = this.recorder.export(this);
        const map = new GroundMap(this.ground, 5);
        map.buildNow();
        downloadJSON((data.track?.name || data.garden.name) + '.race', {
          ...data, groundAtExport: map.canvas.toDataURL('image/jpeg', 0.9), obstacles: MAP_OBSTACLES,
        });
        break;
      }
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
   * R: right the car in place, like a marshal at an RC race. Only as a rescue (see canRight: rolled or tilted,
   * nearly at rest, or stalled); a car that is fine on its wheels is left alone, so R is never a free brake. The
   * running lap continues (the reset is `inPlace`, which LapTimer ignores); while a lap runs the car is held for
   * MARSHAL_S with the clock running, so a roll always costs time. Respawns elsewhere (T, track choice) restart it.
   */
  respawn(): void {
    if (!this.canRight()) {
      if (this.refuseCooldown <= 0) {
        const pad = this.input.device === 'gamepad';
        bus.emit('notify', {
          text: `The car is on its wheels — ${pad ? 'B' : 'R'} only rights a rolled or stuck car`,
          kind: 'info',
          duration: 2.5,
        });
        this.refuseCooldown = 2.5;
      }
      return;
    }
    const s = this.physics.state;
    const lapRunning = !!this.lapTimer.track && this.lapTimer.state.running;
    _fwd.set(0, 0, -1).applyQuaternion(s.quaternion);
    // heading of the car's nose; a car standing on its nose or tail has none: its roof then faces backwards, so the
    // heading is minus its up axis
    if (_fwd.x * _fwd.x + _fwd.z * _fwd.z < 0.01) _fwd.set(0, -1, 0).applyQuaternion(s.quaternion);
    const yaw = Math.atan2(-_fwd.x, -_fwd.z);
    this.physics.reset(s.position.x, s.position.z, Number.isFinite(yaw) ? yaw : SPAWN.yaw, true);
    this.upsideT = this.stuckT = this.stuckRevT = 0;
    this.stallT = 0;
    if (lapRunning) {
      this.marshalT = MARSHAL_S;
      bus.emit('notify', { text: 'Marshal! Back on its wheels — lap continues', kind: 'info', duration: 2 });
    }
  }

  /** T: back to the start line of the active track for a fresh lap (only the clock is reset without a track). */
  restartLap(): void {
    const t = this.lapTimer.track;
    if (t && t.gates.length > 0) {
      const sp = this.startPoseFor(t);
      this.placeCar(sp.x, sp.z, sp.yaw);
    }
    // everybody lines up again behind the start (a fresh go for the opponents too)
    this.opponents.regroup();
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
    this.upsideT = this.stuckT = this.stuckRevT = 0;
    this.marshalT = 0;
    for (let i = 0; i < 30; i++) this.cameraRig.update(1 / 30, this.renderState, this.car);
  }

  setTrack(t: TrackDef | null): void {
    this.recorder.setTrack(t);
    this.lapTimer.setTrack(t);
    this.gateMarkers.setTrack(t);
    this.trackStore.activeId = t?.id ?? null;
    if (this.autopilot.mode === 'track') this.autopilot.setMode('track', t);
    this.opponents.setTrack(t);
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
    if (p.spawn) {
      this.physics.reset(p.spawn[0], p.spawn[1], p.spawn[2]);
      this.marshalT = 0;
    }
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
      cones: { count: this.cones.n, awake: this.cones.awakeCount },
      opponents: this.opponents.info(),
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
